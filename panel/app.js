const $=id=>document.getElementById(id);
const labels={php:'PHP-FPM',nginx:'Nginx',mysql:'MySQL',mariadb:'MariaDB',node:'Node.js',redis:'Redis',mongodb:'MongoDB',phpmyadmin:'phpMyAdmin', 'phpmyadmin-web':'phpMyAdmin Web',phpredisadmin:'phpRedisAdmin',rabbitmq:'RabbitMQ',openresty:'OpenResty',core:'核心服务','mongo-express':'Mongo Express'};
const display=n=>labels[n]||n[0].toUpperCase()+n.slice(1);
const verbs={start:'启动',stop:'停止',restart:'重启',switch:'切换',logs:'日志'};
const states={running:'运行中',restarting:'重启中',paused:'已暂停',exited:'已停止',created:'已创建',dead:'异常',removing:'移除中'};
let token=sessionStorage.getItem('dnmp')||'', state, filter='全部', pending, timer, revision=0;
const element=(tag,text,cls='')=>{
  const node=document.createElement(tag);
  node.textContent=text;
  node.className=cls;
  return node;
};
function button(action,name){
  const b=element('button',verbs[action],action);
  b.dataset.name=name;b.dataset.action=action;
  return b;
}
async function api(body){
  const res=await fetch('/api/'+(body?'action':'status'),{
    method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify(body)
  });
  const data=await res.json();
  if(res.status===401) {sessionStorage.removeItem('dnmp');$('login').hidden=false;$('dashboard').hidden=$('logout').hidden=true;token=''}
  if(!res.ok) throw Error(data.error);
  return data;
}
function renderRows(){
  const rows=$('rows'),query=$('search').value.trim().toLowerCase();
  const fragment=document.createDocumentFragment();
  for(const [group,names] of Object.entries(state.groups)){
    if(filter!=='全部'&&filter!==group)continue;
    for(const n of names){
      if(!`${display(n)} ${n} ${group}`.toLowerCase().includes(query))continue;
      const info=state.services[n]||{}, active=['running','restarting','paused'].includes(info.state);
      const row=element('div','','row'),name=element('div','','name');
      name.append(element('strong',display(n)),element('small',info.image||group));
      const status=state.offline?'未知':info.health==='unhealthy'?'健康异常':info.health==='starting'?'启动中':states[info.state]||'未启动';
      const badge=element('span',status,'badge '+(status==='运行中'?'on':status.includes('异常')?'bad':''));
      const controls=element('div','','actions');
      controls.append(button('logs',n),button('restart',n),button(active?'stop':'start',n));
      for(const b of controls.children)b.disabled=!!state.offline||!!state.job?.busy||(b.dataset.action==='restart'&&!active)||(b.dataset.action==='logs'&&!info.state);
      row.append(name,badge,element('code',info.ports?.map(p=>`:${p}`).join(' ')||'—'),controls);
      fragment.append(row);
    }
  }
  if(!fragment.childNodes.length)fragment.append(element('p','没有匹配的服务','empty'));
  rows.replaceChildren(fragment);
}
function render(){
  $('project').textContent=state.project;
  $('core').textContent=state.core?.map(display).join('、')||'—';
  const all=Object.values(state.groups).flat();
  const running=all.filter(n=>state.services[n]?.state==='running').length;
  $('summary').textContent=state.offline?`${all.length} 个服务 · Docker 未连接`:`${running} / ${all.length} 个服务运行中`;
  $('offline').hidden=!state.offline;$('offline').textContent=state.offline||'';
  if(!$('versions').children.length){
    for(const [name,options] of Object.entries(state.versions)){
      const card=element('section','','card '+name),left=element('div'),select=element('select');
      left.append(element('small',display(name)),element('strong',''),element('small',''));
      select.id='select-'+name;select.setAttribute('aria-label',display(name)+' 目标版本');
      for(const v of options)select.add(new Option(v+(name==='nginx'?(v===options[0]?' 主线':' 稳定') : ''),v));
      select.value=state.selected[name]||options[0];
      card.append(left,select,button('switch',name));$('versions').append(card);
    }
    for(const group of ['全部',...Object.keys(state.groups)]){
      const tab=element('button',group,group===filter?'selected':'');
      tab.onclick=()=>{filter=group;document.querySelector('nav .selected').className='';tab.className='selected';renderRows()};
      $('filters').append(tab);
    }
  }
  for(const name of Object.keys(state.versions)){
    const card=document.querySelector('.card.'+name),sel=$('select-'+name);
    card.querySelector('strong').textContent=state.selected[name]||'—';
    const info=state.services[name];
    card.querySelector('small:last-child').textContent=info?.state==='running'?`运行：${info.version||'未知'}`:'未运行';
    sel.disabled=!!state.offline||!!state.job?.busy;
    const sync=()=>{card.querySelector('button').disabled=sel.disabled||!sel.value||(sel.value===state.selected[name]&&(!info?.version||info.version===sel.value))};
    sel.onchange=sync;sync();
  }
  document.querySelectorAll('.heading [data-action]').forEach(b=>b.disabled=!!state.offline||!!state.job?.busy);
  const j=state.job;
  $('task').hidden=!j;
  if(j){
    $('cancel').hidden=!j.busy||j.recovering||j.committing||j.cancelled;
    $('task').className=j.error?'failed':'';
    $('task').querySelector('summary').textContent=`${verbs[j.action]} ${display(j.name)} ${j.value||''} · ${j.stage}`;
    $('task').querySelector('pre').textContent=[j.detail,j.error].filter(Boolean).join('\n')||'等待 Docker 响应…';
  }
  renderRows();
  $('updated').textContent='更新于 '+new Date().toLocaleTimeString();
}
async function refresh(){
  const seq=++revision;
  clearTimeout(timer);
  try {
    const result=await api();
    if(seq!==revision)return;
    state=result;
    sessionStorage.setItem('dnmp',token);
    $('login').hidden=true;$('dashboard').hidden=$('logout').hidden=false;
    render();
  } catch(e) {
    $('error').textContent=e.message;
    if(state&&token){state.offline=e.message;render()}
  } finally {if(token&&seq===revision) timer=setTimeout(refresh,state?.job?.busy?1500:7000)}
}
const dialog=document.querySelector('dialog');
function show(title,msg,request){
  pending=request;$('title').textContent=title;$('message').textContent=msg;
  $('confirm').hidden=!request;dialog.showModal();
}
document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-action]');if(!b)return;
  const {action,name}=b.dataset,request={action,name},title=verbs[action]+' '+display(name);
  if(action==='logs'){
    try{show(title,(await api(request)).text||'暂无日志')}catch(err){show('读取失败',err.message)}
    return;
  }
  let msg=name==='core'?$('core').textContent:display(name);
  if(action==='switch'){
    request.value=$('select-'+name).value;
    msg=`${state.selected[name]} → ${request.value}\n将重建服务并保存到 .env，期间请求可能短暂中断。`+
      (name==='php'?'\n运行中的 Supervisor 和 Web 服务也会重新加载。':'');
  }else if(action==='stop')msg+='\n依赖此服务的应用可能暂时不可用。数据卷将保留。';
  show(title,msg,request);
});
$('cancel').onclick=()=>show('取消任务','终止当前命令。版本切换已开始重建时将尝试恢复原镜像。普通启停可能已部分生效。',{action:'cancel',value:state.job.time});
$('confirm').onclick=async()=>{
  dialog.close();
  try{await api(pending);await refresh()}catch(e){show('操作失败',e.message)}
};
$('close').onclick=()=>dialog.close();
$('search').oninput=renderRows;
$('refresh').onclick=refresh;
$('logout').onclick=()=>{sessionStorage.removeItem('dnmp');location.reload()};
document.querySelector('form').onsubmit=e=>{e.preventDefault();token=$('key').value.trim();$('key').value='';refresh()};
if(token)refresh();
