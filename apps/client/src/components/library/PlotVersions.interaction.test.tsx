import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("书库剧情编辑、离开、保存确认、冲突、回执丢失与历史预览", async () => {
  const script = `
    import { Window } from "happy-dom";
    import assert from "node:assert/strict";
    const dom = new Window();
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import("react");
    const {createRoot} = await import("react-dom/client");
    const {PlotVersions, requestPlotEditorLeave} = await import("./src/components/library/PlotVersions");
    const box = document.body.appendChild(document.createElement("div"));
    const root = createRoot(box);
    const first = {version: 1, createdAt: "2026-12-13", direction: {
      opening: "起始", trajectory: "故事走向", ending: "初版结局", keyFrames: ["甲","乙"], constraints: [],
    }};
    const rows = [first];
    let saves = 0, fail = false, lost = false, skipped = false, blockedReason = null;
    window.agent = {
      plotHistory: async () => rows.slice().reverse(),
      plotVersion: async (_, v) => { if (!rows[v-1]) throw Error("missing"); return rows[v-1]; },
      savePlotDirection: async req => {
        assert.equal(req.acknowledged, true);
        assert.equal(req.expectedOutlineVersion, 5);
        saves++;
        if (fail || req.baseVersion !== (rows.length || null)) throw Error("冲突");
        const saved = { ...first, version: rows.length+1, direction: req.direction };
        rows.push(saved);
        if (lost) throw Error("回执丢失");
        return { saved, changed:true };
      },
    };
    function render(){
      const current=rows.at(-1);
      const meta=current && {version:current.version,createdAt:first.createdAt,state:rows.length===1?"current":"outdated",
        outlineVersion:5,task:null,source:{origin:"generated",plotVersion:1}};
      if (meta && skipped) Object.assign(meta,{state:"outdated",source:{origin:"none",plotVersion:null}});
      root.render(createElement(PlotVersions,{
        detail:{novel:{id:"book",name:"渡口"},plotDirection:current?.direction ?? null,
          plotCreation:current ? undefined : {outlineVersion:5,blockedReason,source:{origin:"none",plotVersion:null}}},meta,onRegen:()=>{},
        onRefresh:async ()=>{render();return true},
      }));
    }
    const btn=label=>[...box.querySelectorAll("button")].find(b=>b.textContent.trim()===label || b.getAttribute("aria-label")===label);
    const click=label=>act(async()=>{const b=btn(label);assert.ok(b,label);b.click()});
    const fill=(selector,text)=>act(async()=>{
      const el=box.querySelector(selector);
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype,"value").set.call(el,text);
      el.dispatchEvent(new dom.Event("input",{bubbles:true}));
    });
    await act(async()=>render());
    await click("编辑");
    assert.ok(btn("保存新版本").disabled);
    await click("上移关键帧 2");
    assert.equal(box.querySelector('[aria-label="关键帧 1"]').value,"乙");
    await click("删除关键帧 1");
    await click("删除关键帧 1");
    assert.ok(btn("保存新版本").disabled);
    await click("添加关键帧");
    await fill('[aria-label="关键帧 1"]',"丙");
    await click("保存新版本");
    assert.ok(box.textContent.includes("可能与新剧情不匹配"));
    await click("继续编辑");
    assert.equal(saves,0);
    let decision;
    await act(async()=>{decision=requestPlotEditorLeave()});
    await click("继续编辑");
    assert.equal(await decision,false);
    fail=true;
    await click("保存新版本");
    await click("我已了解，保存新版本");
    assert.ok(box.textContent.includes("输入已保留"));
    assert.equal(box.querySelector('[aria-label="关键帧 1"]').value,"丙");
    fail=false;
    rows.push({...first,version:2,direction:{...first.direction,ending:"另一窗口"}});
    await click("保存新版本");
    await click("我已了解，保存新版本");
    assert.ok(btn("保存新版本").disabled);
    await click("已核对，保留手稿并基于最新版继续");
    lost=true;
    await click("保存新版本");
    await act(async()=>{const b=btn("我已了解，保存新版本");b.click();b.click()});
    assert.equal(saves,3);
    assert.equal(rows.length,3);
    assert.deepEqual(rows[2].direction.keyFrames,["丙"]);
    assert.ok(box.textContent.includes("已核实第 3 版"));
    assert.ok(box.textContent.includes("可能不匹配"));
    await click("版本历史");
    await act(async()=>box.querySelector(".plot-history button:last-child").click());
    assert.ok(box.textContent.includes("正在查看历史第 1 版"));
    assert.equal(btn("编辑"),undefined);
    await click("返回当前版");
    await click("编辑");
    await click("添加关键帧");
    await click("取消编辑");
    await click("放弃修改");
    assert.equal(rows.length,3);
    rows.length=0;
    skipped=true;
    blockedReason="请先完成小说创建，再添加剧情走向";
    await act(async()=>render());
    assert.ok(btn("添加剧情走向").disabled);
    blockedReason=null;
    await act(async()=>render());
    assert.ok(box.textContent.includes("尚未设置剧情走向"));
    assert.equal(btn("版本历史"),undefined);
    await click("添加剧情走向");
    assert.ok(btn("保存第 1 版").disabled);
    await click("取消编辑");
    await click("添加剧情走向");
    for(const field of ["opening","trajectory","ending"]) await fill("#plot-"+field+"-book",first.direction[field]);
    await fill('[aria-label="关键帧 1"]',"相遇");
    await click("保存第 1 版");
    assert.ok(box.textContent.includes("已有大纲和正文"));
    await act(async()=>{const b=btn("确认保存第 1 版");b.click();b.click()});
    assert.equal(rows.length,1);
    assert.equal(saves,4);
    assert.ok(box.textContent.includes("已核实第 1 版"));
    assert.ok(box.textContent.includes("当前大纲生成时未使用剧情走向"));
    assert.ok(!box.textContent.includes("第 null 版"));
    assert.ok(btn("编辑"));
    await act(async()=>root.unmount());
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  const errors = await new Response(proc.stderr).text();
  if (await proc.exited) throw new Error(errors);
  expect(errors).toBe("");
}, 15000);
