import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// 真 App + React/DOM，仅替换 Electron IPC。导航状态错配、分组丢节点、管理入口失效应失败。
test("顶栏选中后紧随管理操作，书库整页统一管理并与浏览页共用选中", async () => {
  const script = `
    import {Window} from 'happy-dom';
    const dom=new Window();Object.assign(globalThis,{window:dom,document:dom.document,IS_REACT_ACT_ENVIRONMENT:true});
    const {act,createElement}=await import('react');const {createRoot}=await import('react-dom/client');
    const {App}=await import('./src/App');
    const novel={id:'novel-private',name:'雾港来信',pinned:true,favorite:true,createdAt:'',updatedAt:''};
    const novelB={id:'novel-b',name:'旧城记',pinned:false,favorite:false,createdAt:'',updatedAt:''};
    const detail=(n)=>({novel:n,worldview:{background:{geography:'记忆可以买卖的海港'},taboos:['记忆无法改变过去']},characters:[],migrations:[],migrationVersions:[],documents:[],foreshadows:[],styleReferences:[],
      locations:[{id:'location-private',name:'旧灯塔',description:'主角藏身的废弃灯塔'}],outlineNodes:[]});
    let renamed=null,pinned=null,favorite=null,lastNovelWrites=[];
    dom.agent={isAutostart:()=>false,autoSelectNovelId:()=>null,isSettingsOpen:()=>false,
      listNovels:async()=>[novel,novelB],getNovelDetail:async(id)=>detail(id==='novel-b'?novelB:novel),
      renameNovel:async(id,name)=>{renamed={id,name};return {...novel,name}},
      setNovelPinned:async(id,p)=>{pinned={id,p};return {...novel,pinned:p}},
      setNovelFavorite:async(id,f)=>{favorite={id,f};return {...novel,favorite:f}},
      deleteNovel:async(id)=>({deleted:id}),
      getUiState:async()=>({lastNovelId:null}),
      setLastNovelId:async(id)=>{lastNovelWrites.push(id);return {lastNovelId:id}},
      onMessage:()=>()=>{},onExit:()=>()=>{},onCloseRequested:()=>()=>{},resolveClose:async()=>{},stop:async()=>{}};
    const box=dom.document.createElement('div');dom.document.body.append(box);const root=createRoot(box);
    await act(async()=>root.render(createElement(App)));
    // 未选中：顶栏只有「选择小说」，不出现任何管理操作
    const switcher=()=>box.querySelector('.novel-switcher-trigger');
    const idleLabel=switcher().textContent;
    const actionsWhenIdle=box.querySelectorAll('.novel-actions').length;
    // 下拉纯切换：选中后顶栏紧随操作组（重命名 / 置顶 / 收藏 / 写作偏好 / 删除）
    await act(async()=>switcher().click());
    const optionSelected=box.querySelector('.switcher-option').getAttribute('aria-selected');
    await act(async()=>box.querySelector('.switcher-option').click());
    const headerActions=box.querySelector('.header-left .novel-actions');
    const actionLabels=[...headerActions.querySelectorAll('button')].map(b=>b.getAttribute('aria-label'));
    const pinnedPressed=headerActions.querySelector('[aria-label^="取消置顶"]')?.getAttribute('aria-pressed');
    const persistedOnSelect=lastNovelWrites.slice();
    // 顶栏操作：收藏取反 / 打开重命名弹窗并提交
    await act(async()=>headerActions.querySelector('[aria-label^="取消收藏"]').click());
    await act(async()=>headerActions.querySelector('[aria-label^="重命名"]').click());
    const renameDialog=!!box.querySelector('[aria-label="重命名小说"]');
    await act(async()=>{const input=box.querySelector('#novel-rename-input');Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype,'value').set.call(input,'雾港新篇');input.dispatchEvent(new dom.Event('input',{bubbles:true}))});
    await act(async()=>box.querySelector('#novel-rename-input').dispatchEvent(new dom.KeyboardEvent('keydown',{key:'Enter',bubbles:true})));
    const renameClosed=!box.querySelector('[aria-label="重命名小说"]');
    // 空名不可提交（trim 后为空 → 保存禁用 + 错误提示）
    await act(async()=>box.querySelector('.header-left .novel-actions [aria-label^="重命名"]').click());
    await act(async()=>{const input=box.querySelector('#novel-rename-input');Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype,'value').set.call(input,'   ');input.dispatchEvent(new dom.Event('input',{bubbles:true}))});
    const emptyBlocked={save:box.querySelector('[aria-label="重命名小说"] .dialog-actions button.primary').disabled,error:!!box.querySelector('[aria-label="重命名小说"] .form-error')};
    await act(async()=>box.querySelector('[aria-label="重命名小说"] .dialog-actions button:not(.primary)').click());
    const pinnedAfterHeader=pinned;
    // 结构树选中与分组折叠
    const toggle=box.querySelector('[title="收起地点"]');const expanded=toggle?.getAttribute('aria-expanded');
    await act(async()=>[...box.querySelectorAll('.tree-node')].find(n=>n.textContent==='旧灯塔').click());
    const current=box.querySelector('.tree-node.active').getAttribute('aria-current');
    const content=box.querySelector('.preview').textContent;
    await act(async()=>toggle.click());
    const collapsed=![...box.querySelectorAll('.tree-node')].some(n=>n.textContent==='旧灯塔');
    await act(async()=>box.querySelector('[title="展开地点"]').click());
    const restored=[...box.querySelectorAll('.tree-node')].some(n=>n.textContent==='旧灯塔');
    // 书库整页：进入后展示全部小说，选中行下方展开同一组管理操作
    await act(async()=>box.querySelector('[aria-label="书库管理"]').click());
    const pageOpen=!!box.querySelector('.library-page');
    const pageLabels=[...box.querySelectorAll('.library-page-item .novel-name')].map(n=>n.textContent);
    const pageActiveBefore=[...box.querySelectorAll('.library-page-item.active .novel-name')].map(n=>n.textContent);
    await act(async()=>[...box.querySelectorAll('.library-page .novel-item')].find(n=>n.textContent.includes('旧城记')).click());
    const pageActive=[...box.querySelectorAll('.library-page-item.active .novel-name')].map(n=>n.textContent);
    const pageActionLabels=[...box.querySelectorAll('.library-page .novel-actions button')].map(b=>b.getAttribute('aria-label'));
    await act(async()=>box.querySelector('.library-page .novel-actions [aria-label^="置顶"]').click());
    const persistedOnSwitch=lastNovelWrites.slice();
    // Esc 返回浏览页：选中态已切到第二本
    await act(async()=>window.dispatchEvent(new dom.KeyboardEvent('keydown',{key:'Escape'})));
    const backToBrowse=!!box.querySelector('.workspace');
    const labelAfter=switcher().textContent;
    const treeAfter=box.querySelector('.tree-pane').textContent;
    const result={idleLabel,actionsWhenIdle,optionSelected,actionLabels,pinnedPressed,persistedOnSelect,
      renameDialog,renameClosed,renamed,emptyBlocked,favorite,pinned,pinnedAfterHeader,
      expanded,current,content,collapsed,restored,
      pageOpen,pageLabels,pageActiveBefore,pageActive,pageActionLabels,persistedOnSwitch,backToBrowse,labelAfter,treeAfter,
      leaked:box.textContent.includes('novel-private')||box.textContent.includes('novel-b')||box.textContent.includes('location-private'),
      hasContextMenu:!!box.querySelector('.context-menu')};
    await act(async()=>root.unmount());await dom.happyDOM.close();process.stdout.write(JSON.stringify(result));
  `;
  const proc=Bun.spawn([process.execPath,"--eval",script],{cwd:fileURLToPath(new URL("..",import.meta.url)),stdout:"pipe",stderr:"pipe"});
  const [out,err,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
  expect(err).toBe("");expect(code).toBe(0);
  const result=JSON.parse(out);
  // 未选中：无管理操作
  expect(result.idleLabel).toContain("选择小说");
  expect(result.actionsWhenIdle).toBe(0);
  // 选中后：操作组紧随切换器，五项齐全，开关态可辨
  expect(result.optionSelected).toBe("false");
  expect(result.actionLabels).toEqual([
    "重命名《雾港来信》", "取消置顶《雾港来信》", "取消收藏《雾港来信》",
    "设置《雾港来信》的写作偏好", "删除《雾港来信》",
  ]);
  expect(result.pinnedPressed).toBe("true");
  expect(result.persistedOnSelect).toEqual(["novel-private"]);
  // 重命名弹窗：Enter 提交载荷正确、空名拦截
  expect(result.renameDialog).toBe(true);
  expect(result.renamed).toEqual({id:"novel-private",name:"雾港新篇"});
  expect(result.renameClosed).toBe(true);
  expect(result.emptyBlocked).toEqual({save:true,error:true});
  expect(result.favorite).toEqual({id:"novel-private",f:false});
  expect(result.pinnedAfterHeader).toBeNull();
  // 结构树
  expect(result.expanded).toBe("true");expect(result.current).toBe("true");
  expect(result.content).toContain("主角藏身的废弃灯塔");
  expect(result.collapsed).toBe(true);expect(result.restored).toBe(true);
  // 书库整页：全部小说 + 选中行展开操作 + 与浏览页共用选中态
  expect(result.pageOpen).toBe(true);
  expect(result.pageLabels).toEqual(["雾港来信","旧城记"]);
  // 进入书库页时选中态沿用浏览页当前小说，操作组只出现在选中行
  expect(result.pageActiveBefore).toEqual(["雾港来信"]);
  expect(result.pageActive).toEqual(["旧城记"]);
  expect(result.pageActionLabels).toEqual([
    "重命名《旧城记》", "置顶《旧城记》", "收藏《旧城记》",
    "设置《旧城记》的写作偏好", "删除《旧城记》",
  ]);
  expect(result.persistedOnSwitch).toEqual(["novel-private","novel-b"]);
  expect(result.pinned).toEqual({id:"novel-b",p:true});
  expect(result.backToBrowse).toBe(true);
  expect(result.labelAfter).toContain("旧城记");
  expect(result.treeAfter).toContain("旧灯塔");
  expect(result.hasContextMenu).toBe(false);
  expect(result.leaked).toBe(false);
});

// 展示分区重组不能丢失可选字段、作者指导或世界禁忌，也不能给角色基准增加编辑入口。
test.each(["character", "worldview"])("资料预览分区保留全部设定：%s", async (kind) => {
  const script = `
    import {Window} from 'happy-dom';
    const dom=new Window();Object.assign(globalThis,{window:dom,document:dom.document,IS_REACT_ACT_ENVIRONMENT:true});
    const {act,createElement}=await import('react');const {createRoot}=await import('react-dom/client');
    const {PreviewPane}=await import('./src/components/PreviewPane');
    const {novelDetailSchema}=await import('@novel/shared');
    dom.agent={onMessage:()=>()=>{},onExit:()=>()=>{},onCloseRequested:()=>()=>{},resolveClose:async()=>{},stop:async()=>{}};
    const character={id:'private-character',version:1,updatedAt:'',basicInfo:{name:'林舟',gender:'女',appearance:'银色短发'},
      core:{narrativeRole:'主角',desire:'找回父亲的记忆',fear:'忘记自己的姓名'},background:'灯塔守望者的后代',
      personality:'谨慎而执拗',characterGoal:'重建潮汐档案',creationPurpose:'追问记忆与身份的关系',trajectory:'从逃避到面对',endingDirection:'选择保留伤痛',relationships:'与修复师结成同盟'};
    const worldview={background:{geography:'雾港城邦',fantasyAttributes:'记忆可化为晶体',realWorldMapping:'近代港口社会'},taboos:['记忆不能改变过去','记忆不能凭空创造']};
    const detail=novelDetailSchema.parse({novel:{id:'private-novel',name:'雾港来信',pinned:false,favorite:false,createdAt:'',updatedAt:''},
      worldview,characters:[character],migrations:[],migrationVersions:[],outlineNodes:[],documents:[],foreshadows:[],locations:[],styleReferences:[]});
    const box=dom.document.createElement('div');const root=createRoot(box);const kind=process.env.PROFILE_KIND;
    await act(async()=>root.render(createElement(PreviewPane,{detail,loading:false,error:null,selection:kind==='character'?{kind,characterId:character.id}:{kind}})));
    const groups=[...box.querySelectorAll('section[aria-label]')].map(n=>n.getAttribute('aria-label'));
    const result={groups,text:box.textContent,buttons:[...box.querySelectorAll('button')].map(n=>n.textContent)};
    await act(async()=>root.unmount());await dom.happyDOM.close();process.stdout.write(JSON.stringify(result));
  `;
  const proc=Bun.spawn([process.execPath,"--eval",script],{cwd:fileURLToPath(new URL("..",import.meta.url)),env:{...process.env,PROFILE_KIND:kind},stdout:"pipe",stderr:"pipe"});
  const [out,err,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
  expect(err).toBe("");expect(code).toBe(0);
  const result=JSON.parse(out);
  if(kind === "character") {
    expect(result.groups).toContain("角色内核");expect(result.groups).toContain("创作方向");
    for(const value of ["林舟","女","银色短发","主角","找回父亲的记忆","忘记自己的姓名","灯塔守望者的后代","谨慎而执拗","重建潮汐档案","追问记忆与身份的关系","从逃避到面对","选择保留伤痛","与修复师结成同盟"]) expect(result.text).toContain(value);
    expect(result.text).toContain("角色迁移");expect(result.buttons.join(" ")).not.toContain("编辑角色");
  } else {
    expect(result.groups).toContain("世界背景");expect(result.groups).toContain("世界禁忌");
    for(const value of ["雾港城邦","记忆可化为晶体","近代港口社会","记忆不能改变过去","记忆不能凭空创造"]) expect(result.text).toContain(value);
  }
  expect(result.text).not.toContain("private-");
});

// 结构侧栏整栏收起 / 展开：切换钮在顶栏小说切换器之前，未选中与错误态下同样可用；
// 收起只隐藏侧栏，内容留在 DOM——当前选中、分组折叠和「继续上次创作」入口都不受影响。
test("结构侧栏可整栏收起与展开，切换钮在顶栏且侧栏内容保持挂载", async () => {
  const script = `
    import {Window} from 'happy-dom';
    const dom=new Window();Object.assign(globalThis,{window:dom,document:dom.document,IS_REACT_ACT_ENVIRONMENT:true});
    const {act,createElement}=await import('react');const {createRoot}=await import('react-dom/client');
    const {App}=await import('./src/App');
    const novel={id:'novel-private',name:'雾港来信',pinned:false,favorite:false,createdAt:'',updatedAt:''};
    const novelB={id:'novel-b',name:'旧城记',pinned:false,favorite:false,createdAt:'',updatedAt:''};
    const detail={novel,worldview:{background:{geography:'记忆可以买卖的海港'},taboos:['记忆无法改变过去']},characters:[],migrations:[],migrationVersions:[],documents:[],foreshadows:[],styleReferences:[],
      locations:[{id:'location-private',name:'旧灯塔',description:'主角藏身的废弃灯塔'}],outlineNodes:[],
      pendingRuns:[{id:'run-1',kind:'create',targetId:null,stage:'character',status:'pending',reason:null,updatedAt:''}]};
    dom.agent={isAutostart:()=>false,autoSelectNovelId:()=>null,isSettingsOpen:()=>false,
      listNovels:async()=>[novel,novelB],getNovelDetail:async(id)=>{if(id==='novel-b')throw new Error('库读取失败');return detail;},
      getUiState:async()=>({lastNovelId:null}),setLastNovelId:async(id)=>({lastNovelId:id}),
      onMessage:()=>()=>{},onExit:()=>()=>{},onCloseRequested:()=>()=>{},resolveClose:async()=>{},stop:async()=>{}};
    const box=dom.document.createElement('div');dom.document.body.append(box);const root=createRoot(box);
    await act(async()=>root.render(createElement(App)));
    const q=s=>box.querySelector(s),qa=s=>[...box.querySelectorAll(s)];
    // DOCUMENT_POSITION_FOLLOWING = 4：切换钮在文档顺序上位于小说切换器之前
    const snap=()=>{const b=q('.header-left .structure-toggle');const switcher=q('.novel-switcher');return {collapsed:q('.browse-app').classList.contains('structure-collapsed'),
      inHeader:!!b&&q('.header-left').firstElementChild===b,beforeSwitcher:!!b&&!!switcher&&(b.compareDocumentPosition(switcher)&4)!==0,
      label:b?.getAttribute('aria-label'),expanded:b?.getAttribute('aria-expanded'),controls:b?.getAttribute('aria-controls'),controlledExists:!!dom.document.getElementById('structure-pane'),
      paneMounted:!!q('#structure-pane .tree-pane-content'),headToggle:!!q('.structure-head .structure-toggle'),
      nodes:qa('.structure .tree-node:not(.muted)').length,resume:qa('.resume-entry').length,alert:!!q('.browse-panel-state[role="alert"]'),hint:!!q('.browse-panel-state:not([role="alert"])'),
      groupToggle:q('section[aria-label="地点"] .tree-toggle')?.getAttribute('aria-expanded')??null,preview:q('.preview-pane')?.textContent??''};};
    const toggleBefore=q('.header-left .structure-toggle');
    // 未选中小说：空态下切换钮可用；收起后空态卡仍留在 DOM
    const idle=snap();
    await act(async()=>q('.header-left .structure-toggle').click());const idleCollapsed=snap();
    await act(async()=>q('.header-left .structure-toggle').click());const idleReopened=snap();
    // 选中小说 → 选中地点条目
    await act(async()=>q('.novel-switcher-trigger').click());
    await act(async()=>q('.switcher-option').click());
    await act(async()=>qa('.tree-node').find(n=>n.textContent==='旧灯塔').click());
    const nodeBefore=q('.tree-node.active[title="旧灯塔"]');
    const picked=snap();
    // 收起再展开：树节点、恢复入口与预览内容全程不变，选中的节点是同一个元素（没有被卸载重建）
    await act(async()=>q('.header-left .structure-toggle').click());const collapsed=snap();
    const sameNodeHidden=nodeBefore===q('.tree-node.active[title="旧灯塔"]');
    await act(async()=>q('.header-left .structure-toggle').click());const reopened=snap();
    const sameNode=nodeBefore===q('.tree-node.active[title="旧灯塔"]');
    // 收起「地点」分组后再收放侧栏：分组折叠状态保持
    await act(async()=>q('[title="收起地点"]').click());
    const selected=snap();
    await act(async()=>q('.header-left .structure-toggle').click());const groupCollapsedHidden=snap();
    await act(async()=>q('.header-left .structure-toggle').click());const groupCollapsedBack=snap();
    await act(async()=>q('[title="展开地点"]').click());
    // 详情读取失败：错误卡在收起 / 展开前后都留在 DOM
    await act(async()=>q('.novel-switcher-trigger').click());
    await act(async()=>qa('.switcher-option').find(n=>n.textContent.includes('旧城记')).click());
    for(let i=0;i<4;i++)await act(async()=>{await new Promise(r=>setTimeout(r,0));});
    const failed=snap();
    await act(async()=>q('.header-left .structure-toggle').click());const failedCollapsed=snap();
    await act(async()=>q('.header-left .structure-toggle').click());const failedReopened=snap();
    const result={idle,idleCollapsed,idleReopened,picked,collapsed,reopened,sameNodeHidden,sameNode,selected,groupCollapsedHidden,groupCollapsedBack,sameToggle:toggleBefore===q('.header-left .structure-toggle'),failed,failedCollapsed,failedReopened};
    await act(async()=>root.unmount());await dom.happyDOM.close();process.stdout.write(JSON.stringify(result));
  `;
  const proc=Bun.spawn([process.execPath,"--eval",script],{cwd:fileURLToPath(new URL("..",import.meta.url)),stdout:"pipe",stderr:"pipe"});
  const [out,err,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
  expect(err).toBe("");expect(code).toBe(0);
  const result=JSON.parse(out);
  const open={collapsed:false,inHeader:true,beforeSwitcher:true,label:"收起结构侧栏",expanded:"true",controls:"structure-pane",controlledExists:true,paneMounted:true,headToggle:false};
  const hidden={...open,collapsed:true,label:"展开结构侧栏",expanded:"false"};
  // 未选中小说：切换钮在顶栏左侧操作区首位、小说切换器之前；面板头部不再有切换钮
  expect(result.idle).toMatchObject({...open,nodes:0,resume:0,hint:true,alert:false});
  // 收起只隐藏侧栏：空态卡仍留在 DOM
  expect(result.idleCollapsed).toMatchObject({...hidden,nodes:0,resume:0,hint:true});
  expect(result.idleReopened).toMatchObject({...open,hint:true});
  expect(result.sameToggle).toBe(true);
  // 选中小说：小说信息 / 世界观 / 旧灯塔三个节点 + 一条恢复入口
  expect(result.picked).toMatchObject({...open,nodes:3,resume:1,groupToggle:"true",hint:false});
  expect(result.picked.preview).toContain("主角藏身的废弃灯塔");
  // 收起、展开：节点、恢复入口与预览内容全程不变，选中节点在收起时与展开后都是同一个元素
  expect(result.collapsed).toMatchObject({...hidden,nodes:3,resume:1,groupToggle:"true"});
  expect(result.collapsed.preview).toBe(result.picked.preview);
  expect(result.reopened).toMatchObject(result.picked);
  expect(result.sameNodeHidden).toBe(true);
  expect(result.sameNode).toBe(true);
  // 收起地点分组后再收放侧栏：分组折叠状态保持（旧灯塔仍被分组收起）
  expect(result.selected).toMatchObject({...open,nodes:2,resume:1,groupToggle:"false"});
  expect(result.groupCollapsedHidden).toMatchObject({...hidden,nodes:2,resume:1,groupToggle:"false"});
  expect(result.groupCollapsedBack).toMatchObject(result.selected);
  // 详情读取失败：错误卡在收起 / 展开前后都留在 DOM，切换钮照常可用
  expect(result.failed).toMatchObject({...open,alert:true,nodes:0,resume:0});
  expect(result.failedCollapsed).toMatchObject({...hidden,alert:true});
  expect(result.failedReopened).toMatchObject({...open,alert:true});
});
