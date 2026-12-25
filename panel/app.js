const $=id=>document.getElementById(id);
const legacyPHP=v=>/^([57]\.|8\.[01]\.)/.test(v);
const labels={php:'PHP-FPM',nginx:'Nginx',mysql:'MySQL',mariadb:'MariaDB',node:'Node.js',redis:'Redis',mongodb:'MongoDB',phpmyadmin:'phpMyAdmin', 'phpmyadmin-web':'phpMyAdmin Web',phpredisadmin:'phpRedisAdmin',rabbitmq:'RabbitMQ',openresty:'OpenResty',core:'核心服务','mongo-express':'Mongo Express'};
const display=n=>labels[n]||n[0].toUpperCase()+n.slice(1);
const verbs={start:'启动',stop:'停止',restart:'重启',switch:'切换',update:'更新',logs:'日志',backupMysql:'全库备份',site:'保存网站'};
Object.assign(verbs,{containerStart:'启动',containerStop:'停止',containerRestart:'重启',resume:'恢复',
  containerLogs:'日志',createStart:'创建并启动',build:'构建',buildStart:'构建并启动'});
let updates,checking=false,checkedRevision,recheckAt=0;
async function checkUpdates(){
  if(checking||!state||state.offline)return;
  const id=state.revision;
  checkedRevision=id;checking=true;
  updates=undefined;
  renderRows();
  recheckAt=Date.now()+60000;
  $('checkUpdates').disabled=true;
  $('updateStatus').textContent='正在检查同分支更新…';
  try{
    const result=await api(undefined,'updates');
    if(result.revision!==state?.revision){checkedRevision=undefined;return}
    recheckAt=Date.now()+600000;
    updates=result;
    const rows=Object.values(result.rows);
    $('updateStatus').textContent=`同分支更新 · ${rows.filter(r=>r.value).length} 项可更新 · ${rows.filter(r=>r.message==='本分支已最新').length} 项已最新 · 清单缓存 10 分钟`;
    renderRows();
  }catch(e){$('updateStatus').textContent='检测失败：'+e.message}
  finally{checking=false;$('checkUpdates').disabled=!!state?.offline}
}
$('checkUpdates').onclick=checkUpdates;
const states={running:'运行中',restarting:'重启中',paused:'已暂停',exited:'已停止',created:'已创建',dead:'异常',removing:'移除中'};
sessionStorage.removeItem('dnmp');
let token=sessionStorage.getItem('dnmp-session')||'', state, filter='全部', pending, timer, revision=0;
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
function signedOut(){
  clearTimeout(timer);revision++;state=null;token='';
  updates=checkedRevision=undefined;
  sessionStorage.removeItem('dnmp-session');
  $('login').hidden=false;$('dashboard').hidden=$('account').hidden=true;
  document.querySelectorAll('dialog[open]').forEach(d=>d.close());
}
async function api(body,route=body?'action':'status'){
  const res=await fetch('/api/'+route,{
    method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify(body)
  });
  const data=await res.json();
  if(res.status===401&&route!=='login')signedOut();
  if(!res.ok) throw Error(data.error);
  return data;
}
function renderContainers(){
  if($('containers').hidden||!state)return;
  const items=[...(state.containers||[])],count=items.length;
  const running=items.filter(c=>c.state==='running').length;
  for(const [service,config] of Object.entries(state.catalog||{})){
    if(!items.some(c=>c.service===service))items.push({service,image:config.image});
  }
  $('containerCount').textContent=`${count} 个容器 · ${running} 运行中 · ${items.length-count} 未创建`;
  const query=$('containerSearch').value.trim().toLowerCase(),filter=$('containerFilter').value;
  const fragment=document.createDocumentFragment();
  for(const item of items){
    const {service:n,id,image,name,state:status}=item;
    const kind=!id?'missing':status==='running'?'running':['exited','created'].includes(status)?'stopped':'other';
    if(filter!=='all'&&kind!==filter)continue;
    if(![n,display(n),id,image,name].join(' ').toLowerCase().includes(query))continue;
    const row=element('div','','containerRow'),left=element('div'),right=element('div','','actions');
    left.append(element('strong',name||display(n)),element('small',image));
    if(id)left.append(element('small',`${id.slice(0,12)} · ${item.status||states[status]||status}`));
    if(item.mappings?.length)left.append(element('small',item.mappings.join(' · ')));
    const health={healthy:'健康',unhealthy:'异常',starting:'检查中'}[item.health];
    const badge=element('span',(states[status]||status||'未创建')+(health?` · ${health}`:''),
      'badge '+(health==='异常'?'bad':kind==='running'?'on':''));
    const actions=id?['containerLogs']:['createStart'];
    if(kind==='running'||status==='restarting')actions.push('containerRestart','containerStop');
    if(status==='paused')actions.push('resume');
    if(kind==='stopped')actions.push('containerStart');
    if(state.catalog[n]?.build)actions.push('build','buildStart');
    for(const action of actions){
      const b=button(action,n);
      b.dataset.container=id||'';
      b.disabled=!!state.offline||!!state.job?.busy;
      if(action==='buildStart'&&state.catalog[n].needsPHP&&state.services.php?.state!=='running'){
        b.disabled=true;b.title='请先启动 PHP';
      }
      right.append(b);
    }
    row.append(left,badge,right);fragment.append(row);
  }
  if(!fragment.childNodes.length)fragment.append(element('p',state.offline?'Docker 未连接':'没有匹配的容器','empty'));
  $('containerRows').replaceChildren(fragment);
}
verbs.site='网站配置';
const siteForm=$('siteForm'), fields=siteForm.elements, siteDialog=$('siteDialog');
const siteRequest=site=>({action:'site',name:'nginx',revision:state.revision,site:{revision:state.websites.revision,...site}});
function siteDetails(item){
  const box=$('originalSettings');
  box.replaceChildren();box.hidden=!item?.file;
  if(box.hidden)return;
  function readOnly(parent,label,value){
    const line=element('label',label+' · 只读');
    const input=element('input','');
    input.readOnly=true;input.value=value;input.title=value;
    input.onclick=()=>input.select();
    line.append(input);parent.append(line);
  }
  function add(parent,row){
    if(row.scope)readOnly(parent,'匹配路径（location）',row.scope);
    const line=element('label',row.label);
    if(row.field!=null){
      const input=element(row.options?'select':'input','');
      if(row.options)for(const v of row.options)input.add(new Option(v,v));
      input.value=row.initial??row.value;
      input.required=true;input.spellcheck=false;
      input.dataset.field=row.field;input.dataset.initial=input.value;
      input.setAttribute('aria-label',row.label+' '+(row.scope||row.hint||''));
      input.oninput=()=>line.classList.toggle('siteModified',input.value!==input.dataset.initial);
      line.append(input);
      if(row.hint)line.append(element('small',row.hint));
    }else if(row.rule!=null){
      const select=element('select','');
      select.dataset.rule=row.rule;select.dataset.initial=row.value;
      select.setAttribute('aria-label',row.label+' '+row.scope);
      for(const v of new Set([row.value,'off','1d','7d','30d','365d']))select.add(new Option(v,v));
      line.append(select);
    }else readOnly(parent,row.label,row.value);
    if(row.field!=null||row.rule!=null)parent.append(line);
    if(row.container)readOnly(parent,'容器路径',row.container);
  }
  add(box,{label:'Nginx 配置文件',value:item.file});
  if(item.legacy)box.append(element('small','白色输入框可编辑，灰色只读框点击即可全选。路径请填写宿主机上的实际位置，目录须已存在。'));
  if(item.legacy&&!item.dir)box.append(element('small','此配置未单独指定网站根目录（root）。'));
  if(item.directory)add(box,{label:'网站目录',value:item.directory});
  if(item.chainPath){
    add(box,{label:'证书链',value:item.chainPath});
    add(box,{label:'私钥路径',value:item.keyPath});
  }
  for(const group of item.groups||[]){
    const block=element('fieldset','');
    block.append(element('legend',group.domains.join(' · ')));
    readOnly(block,'绑定域名',group.domains.join(' '));
    if(group.listeners?.length)for(const listener of group.listeners)add(block,listener);
    else if(group.listen.length)add(block,{label:'监听',value:group.listen.join(' · ')});
    for(const [title,labels] of [
      ['网站目录与配置',['网站目录','别名目录','默认首页','配置引用','请求体上限','Gzip']],
      ['SSL 证书',['证书链','私钥路径']],['PHP 与反向代理',['PHP / FastCGI','反向代理']],
      ['缓存规则',['浏览器缓存','代理缓存','FastCGI 缓存']],['日志',['访问日志','错误日志']]
    ]){
      const rows=group.rows.filter(r=>labels.includes(r.label));
      if(!rows.length)continue;
      block.append(element('h4',title));
      for(const row of rows)add(block,row);
    }
    box.append(block);
  }
}
function editSite(item){
  const request=siteRequest({id:item?.id});
  siteForm.reset();
  const original=!!item?.legacy;
  for(const k of ['domains','dir','mode','cache','limit','enabled','gzip','redirect','ssl']){
    fields[k].disabled=original;
    fields[k].parentElement.hidden=original;
  }
  siteDetails(item);
  $('saveSite').hidden=original&&!item.singleCert&&!siteForm.querySelector('[data-rule],[data-field]');
  $('sitePath').textContent=state.adopted?'/home/www/web/dnmp-sites/':'sites/';
  $('siteHelp').hidden=original;
  $('siteTitle').textContent=item?'编辑网站':'添加网站';
  $('siteError').textContent='';
  fields.domains.value=item?.domains.join(' ')||'';
  fields.dir.value=item?.dir||'';
  fields.welcome.parentElement.hidden=!!item;
  fields.welcome.checked=!item;
  for(const k of ['mode','cache','limit'])fields[k].value=item?.[k]??({mode:'php',cache:7,limit:64})[k];
  for(const k of ['enabled','gzip','ssl','redirect'])fields[k].checked=item?.[k]??['enabled','gzip'].includes(k);
  $('certNote').textContent=item?.ssl?'替换证书时请同时选择证书链和私钥。':'请选择覆盖全部域名的证书和对应私钥。';
  fields.ssl.onchange=()=>$('tlsFields').hidden=!fields.ssl.checked||(original&&!item.singleCert);
  fields.ssl.onchange();
  siteForm.onsubmit=async e=>{
    e.preventDefault();
    $('saveSite').disabled=true;
    try{
      const s={...request.site};
      if(original){
        s.rules={};
        s.edits={};
        for(const el of siteForm.querySelectorAll('[data-field]'))if(el.value.trim()!==el.dataset.initial)s.edits[el.dataset.field]=el.value.trim();
        for(const el of siteForm.querySelectorAll('[data-rule]'))if(el.value!==el.dataset.initial)s.rules[el.dataset.rule]=el.value;
        const chain=fields.chain.files[0],key=fields.key.files[0];
        if(!chain&&!key&&!Object.keys(s.edits).length&&!Object.keys(s.rules).length)throw Error('请先修改需要保存的设置');
        if(chain||key){
          if(!chain||!key||chain.size+key.size>120000)throw Error('请同时提供证书和私钥，合计不超过 120 KB');
          [s.chain,s.key]=await Promise.all([chain.text(),key.text()]);
        }
        await api({...request,site:s});siteDialog.close();await refresh();return;
      }
      for(const k of ['domains','dir','mode','cache','limit'])s[k]=fields[k].value.trim();
      s.dir||=s.domains.split(/[\s,，]+/)[0].toLowerCase();
      for(const k of ['enabled','gzip','ssl','redirect','welcome'])s[k]=fields[k].checked;
      if(s.ssl){
        const chain=fields.chain.files[0], key=fields.key.files[0];
        if((chain||key||!item?.ssl)&&!(chain&&key))throw Error('请同时选择证书链和私钥');
        if(chain){
          if(chain.size+key.size>120000)throw Error('证书和私钥合计不能超过 120 KB');
          [s.chain,s.key]=await Promise.all([chain.text(),key.text()]);
        }
      }
      await api({...request,site:s});
      siteDialog.close();await refresh();
    }catch(err){$('siteError').textContent=err.message}
    finally{$('saveSite').disabled=false}
  };
  siteDialog.showModal();
}
$('closeSite').onclick=()=>siteDialog.close();
siteDialog.onclose=()=>siteForm.reset();
$('addSite').onclick=()=>editSite();
$('siteSearch').oninput=renderSites;
function renderSites(){
  if($('sites').hidden||!state)return;
  const nginx=state.services.nginx;
  const port=n=>nginx?.mappings?.find(p=>p.includes(` → ${n}/`))?.split(' ')[0];
  const problem=state.siteError||state.offline||(!state.websites?'请重启面板服务以加载网站管理接口。':
    nginx?.state!=='running'?'请先启动 Nginx':
    !port(443)?'请按新版 Compose 配置重新创建 PHP 和 Nginx':'');
  const blocked=!!(problem||state.job?.busy||!state.websites);
  $('addSite').disabled=blocked;
  $('siteNote').textContent=problem||`默认网站 www/ · HTTP ${port(80)} · HTTPS ${port(443)}。本机访问请在 hosts 中将域名指向 127.0.0.1。`;
  const q=$('siteSearch').value.trim().toLowerCase(),rows=$('siteRows');
  if(state.adopted&&!problem)$('siteNote').textContent=`已接管 ${state.domains.length} 个域名。编辑可查看宿主机路径和容器路径。新增目录：/home/www/web/dnmp-sites/`;
  const all=state.websites?.sites||[];
  const items=all.filter(s=>[...s.domains,s.dir,s.file,s.directory,s.chainPath,s.keyPath,...(s.groups||[]).flatMap(g=>g.rows.flatMap(r=>[r.value,r.container]))].some(v=>v?.toLowerCase().includes(q)));
  $('siteCount').textContent=`${items.length} / ${all.length} 个网站`;
  rows.replaceChildren();
  if(!items.length&&!problem)rows.append(element('div',q?'未找到匹配网站':'点击「添加网站」创建第一个域名站点。','containerRow'));
  for(const s of items){
    const row=element('div','','containerRow'),info=element('div'),actions=element('div','','actions');
    const link=element('a',s.domains[0]);
    if(!problem&&s.enabled){
      link.href=`${s.ssl?'https':'http'}://${s.domains[0]}:${port(s.ssl?443:80)}/`;
      link.target='_blank';link.rel='noreferrer';
    }
    info.append(link);
    if(s.domains.length>1)info.append(element('small',s.domains.slice(1).join(' · ')));
    if(s.legacy){
      const target=s.groups.flatMap(g=>g.rows).find(r=>r.label==='反向代理')?.value;
      info.append(element('small',`${s.mode} · ${s.dir||target||s.file} · ${s.ssl?'SSL':'HTTP'}${s.caches.length?' · '+s.caches.join(' / '):''}`));
    }
    else info.append(element('small',`${state.adopted?'/home/www/web/dnmp-sites/':'sites/'}${s.dir} · ${{php:'PHP',static:'静态',spa:'SPA'}[s.mode]} · ${s.cache?`缓存 ${s.cache} 天`:'不缓存'}`),
      element('small',s.ssl?`SSL 到期 ${new Date(s.expires).toLocaleDateString()}${s.redirect?' · 强制 HTTPS':''}`:'未开启 SSL'));
    const add=(text,fn,cls='')=>{
      const b=element('button',text,cls);b.disabled=blocked;b.onclick=fn;actions.append(b);
    };
    add('编辑',()=>editSite(s));
    const toggle=s.enabled?'停用':'启用';
    add(toggle,()=>show(toggle+'网站',s.domains.join('、'),siteRequest({...(s.legacy?{id:s.id}:s),enabled:!s.enabled})));
    if(!s.legacy)add('删除',()=>show('删除网站',`移除 ${s.domains.join('、')} 的配置和证书，保留 ${s.dir} 中的文件。`,siteRequest({id:s.id,remove:true})),'containerStop');
    row.append(info,element('span',s.enabled?'已启用':'已停用','badge'),actions);rows.append(row);
  }
}
const views=['components','containers','sites'];
for(const view of views)$(view+'Tab').onclick=()=>{
  for(const key of views){
    $(key).hidden=view!==key;
    $(key+'Tab').setAttribute('aria-pressed',String(key===view));
  }
  renderContainers();
  renderSites();
};
$('containerSearch').oninput=$('containerFilter').onchange=renderContainers;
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
      const offer=updates&&updates.revision===state.revision?updates.rows[n]:null;
      if(offer){
        const drift=info.version&&offer.current!==info.version;
        const mismatch=offer.previous&&info.image&&n!=='php'&&info.image!==offer.previous;
        name.append(element('small',(offer.current?`配置 ${offer.current} · `:'')+
          (drift?`运行 ${info.version}，请先核对`:mismatch?'容器镜像与配置不一致':offer.message||`可更新至 ${offer.value}`)));
        if(offer.value&&!drift&&!mismatch){
          const upgrade=button('update',n);
          upgrade.textContent=`更新至 ${offer.value}`;
          upgrade.disabled=!!state.offline||!!state.job?.busy;
          name.append(upgrade);
        }
      }
      if(n==='php'){
        const installed=state.extensions?.installed;
        const details=element('details');
        details.id='installed';
        details.open=!!$('installed')?.open;
        details.append(element('summary',installed?`已加载扩展（${installed.length}）`:'已加载扩展'));
        if(installed){
          const list=element('div');
          for(const ext of [...installed].sort())list.append(element('code',ext));
          details.append(list);
        }else details.append(element('small',info.state==='running'?'读取失败，请刷新':'请先启动 PHP'));
        name.append(details);
      }
      const status=state.offline?'未知':info.health==='unhealthy'?'健康异常':info.health==='starting'?'启动中':states[info.state]||'未启动';
      const badge=element('span',status,'badge '+(status==='运行中'?'on':status.includes('异常')?'bad':''));
      const controls=element('div','','actions');
      controls.append(button('logs',n),button('restart',n),button(active?'stop':'start',n));
      if(state.adopted&&n==='mysql'&&info.state==='running')controls.append(button('backupMysql',n));
      for(const b of controls.children)b.disabled=!!state.offline||!!state.job?.busy||(b.dataset.action==='restart'&&!active)||(b.dataset.action==='logs'&&!info.state);
      row.append(name,badge,element('code',[...new Set(info.ports||[])].join('、')||'—'),controls);
      fragment.append(row);
    }
  }
  if(!fragment.childNodes.length)fragment.append(element('p','没有匹配的服务','empty'));
  rows.replaceChildren(fragment);
}
function render(){
  $('restartPanel').disabled=!!state.job?.busy;
  $('checkUpdates').disabled=checking||!!state.offline;
  if(updates&&Date.now()>=recheckAt)updates=undefined;
  if(!state.offline&&!state.job?.busy&&!checking&&(checkedRevision!==state.revision||Date.now()>=recheckAt))checkUpdates();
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
      for(const v of options)select.add(new Option(v+(name==='nginx'?(v===options[0]?' 主线':' 稳定') : legacyPHP(v)?' 已停止支持':''),v));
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
    if(state.selected[name]&&sel.dataset.current!==state.selected[name]){
      for(const option of [...sel.options])if(!state.versions[name].includes(option.value))option.remove();
      if(![...sel.options].some(o=>o.value===state.selected[name]))sel.add(new Option(state.selected[name],state.selected[name]),0);
      sel.value=sel.dataset.current=state.selected[name];
    }
    card.querySelector('strong').textContent=state.selected[name]||'—';
    const info=state.services[name];
    card.querySelector('small:last-child').textContent=info?.state==='running'?`运行：${info.version||'未知'}`:'未运行';
    sel.disabled=!!state.offline||!!state.job?.busy||(state.adopted&&!info?.version);
    const sync=()=>{
      const same=sel.value===state.selected[name]&&(!info?.version||info.version===sel.value);
      const btn=card.querySelector('button');
      btn.disabled=sel.disabled||!sel.value||(same&&name!=='php');
      btn.textContent=same&&name==='php'?'配置扩展':'切换';
    };
    sel.onchange=sync;sync();
  }
  document.querySelectorAll('.heading [data-action]').forEach(b=>b.disabled=!!state.offline||!!state.job?.busy);
  const j=state.job;
  $('task').hidden=!j;
  if(j){
    $('cancel').hidden=!j.busy||j.recovering||j.committing||j.cancelled;
    $('task').className=j.error?'failed':'';
    $('task').querySelector('summary').textContent=`${verbs[j.action]} ${display(j.name)} ${String(j.value||'').slice(0,12)} · ${j.stage}`;
    $('task').querySelector('pre').textContent=[j.detail,j.notice,j.error].filter(Boolean).join('\n')||'等待 Docker 响应…';
  }
  renderRows();
  renderContainers();
  renderSites();
  $('updated').textContent='更新于 '+new Date().toLocaleTimeString();
}
async function refresh(){
  const seq=++revision;
  clearTimeout(timer);
  try {
    const result=await api();
    if(seq!==revision)return;
    state=result;
    sessionStorage.setItem('dnmp-session',token);
    $('login').hidden=true;$('dashboard').hidden=$('account').hidden=false;
    $('change').textContent=state.passwordSet?'修改管理密码':'设置管理密码';
    render();
  } catch(e) {
    $('error').textContent=e.message;
    if(state&&token){state.offline=e.message;render()}
  } finally {if(token&&seq===revision) timer=setTimeout(refresh,state?.job?.busy?1500:7000)}
}
const dialog=document.querySelector('dialog');
function show(title,msg,request){
  pending=request;$('title').textContent=title;$('message').textContent=msg;
  const php=['switch','update'].includes(request?.action)&&request.name==='php';
  $('extensions').hidden=!php;
  if(php){
    $('rebuild').checked=false;
    const {optional,required,selected,legacyCompose}=state.extensions;
    $('required').textContent=(legacyCompose?'旧版配置仅支持默认扩展，请升级 compose.yaml。':'')+'始终安装：'+required.join('、');
    $('options').replaceChildren(...optional.map(ext=>{
      const label=element('label'),input=element('input');
      input.type='checkbox';input.value=ext;input.checked=selected.includes(ext);
      input.disabled=legacyCompose;
      label.append(input,ext);
      return label;
    }));
  }
  $('confirm').hidden=!request;dialog.showModal();
}
document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-action]');if(!b)return;
  const {action,name}=b.dataset,request={action,name},title=verbs[action]+' '+display(name);
  if(b.dataset.container!==undefined){
    request.value=b.dataset.container;
    request.revision=state.revision;
  }
  if(action==='logs'||action==='containerLogs'){
    try{show(title,(await api(request)).text||'暂无日志')}catch(err){show('读取失败',err.message)}
    return;
  }
  let msg=name==='core'?$('core').textContent:display(name);
  if(action==='backupMysql')msg='导出全部数据库、存储过程、事件和触发器，压缩保存到服务器 /var/lib/dnmp/mysql-backups/。';
  if(b.dataset.container!==undefined){
    const item=state.containers.find(c=>c.id===request.value);
    msg=item?`${item.name} · ${item.id.slice(0,12)}\n${item.image}`:state.catalog[name].image;
    if(action==='build')msg+='\n只构建镜像，现有容器继续使用原镜像。';
    if(action==='buildStart')msg+='\n将构建镜像并重新创建容器，服务可能短暂中断。'+
      (name==='php'?'PHP 将忽略构建缓存，并同步运行中的 Supervisor 和网站代理。':'');
    if(action==='createStart')msg+='\n按当前配置创建容器并启动所需依赖。';
    if(['containerStop','containerRestart'].includes(action))msg+='\n依赖此容器的应用可能暂时不可用。';
  }else if(action==='update'){
    const offer=updates.rows[name];
    request.revision=updates.revision;
    request.value=offer.value;
    msg=`${display(name)} ${offer.current} → ${offer.value}\n更新后保存到 .env，运行中的服务可能短暂中断。`;
    if(['mysql','mariadb','redis','mongodb','rabbitmq','elasticsearch'].includes(name))
      msg+='\n请先备份数据。恢复旧镜像无法撤销数据格式变更。';
    if(name==='php')msg+='\n将复用匹配镜像或编译所选扩展，并同步运行中的 Supervisor。';
    if(!['php','nginx'].includes(name)&&!state.services[name]?.state)msg+='\n仅拉取镜像并保存配置，不启动服务。';
  }else if(action==='switch'){
    request.revision=state.revision;
    request.value=$('select-'+name).value;
    msg=`${state.selected[name]} → ${request.value}\n将重建服务并保存到 .env，期间请求可能短暂中断。`+
      (name==='php'?'\n优先复用本地镜像，仅在缺少对应版本和扩展组合时编译。运行中的 Supervisor 和 Web 服务也会重新加载。':'');
    if(name==='php'&&legacyPHP(request.value)){
      msg+='\n该版本已停止官方支持，仅建议用于隔离的旧项目。';
      if(parseFloat(request.value)<7.4)msg+='\n默认 MySQL 的认证方式与该版本不兼容，请先配置 MariaDB 或兼容数据库。';
    }
  }else if(action==='stop')msg+='\n依赖此服务的应用可能暂时不可用。数据卷将保留。';
  if(state.adopted&&['update','switch'].includes(action))msg=`${state.selected[name]} → ${request.value}\n使用原项目构建参数，验证镜像后重建单个容器，期间可能短暂中断。`;
  show(title,msg,request);
});
$('cancel').onclick=()=>show('取消任务','终止当前命令。版本切换已开始重建时将尝试恢复原镜像。普通启停可能已部分生效。',{action:'cancel',value:state.job.time});
$('restartPanel').onclick=()=>show('重启面板','仅重启管理面板，容器和网站继续运行。重启完成后请重新登录。',{action:'restartPanel'});
async function restartPanel(){
  clearTimeout(timer);revision++;
  $('restartPanel').disabled=true;
  try{
    const {instance}=await api({},'restart');
    signedOut();
    $('login').querySelector('form').hidden=true;
    $('hint').textContent='面板正在重启，等待服务恢复…';
    for(let i=0;i<40;i++){
      await new Promise(done=>setTimeout(done,500));
      const current=await fetch('/api/instance',{cache:'no-store',signal:AbortSignal.timeout(1500)})
        .then(r=>r.ok?r.json():null).catch(()=>null);
      if(current?.instance&&current.instance!==instance){
        sessionStorage.setItem('panel-restarted','1');
        location.reload();return;
      }
    }
    $('hint').textContent='尚未连接到新面板，请稍后刷新或检查面板服务。';
    $('login').querySelector('form').hidden=false;
  }catch(e){
    show('重启失败',e.message==='未知请求'?'当前进程版本较旧，请先在本机手动重启一次面板。':e.message);
    if(token)await refresh();
  }
}
$('confirm').onclick=async()=>{
  if(pending.action==='restartPanel'){dialog.close();return restartPanel()}
  if(!$('extensions').hidden){
    pending.extensions=[...$('options').querySelectorAll(':checked')].map(n=>n.value);
    pending.rebuild=$('rebuild').checked;
  }
  dialog.close();
  try{await api(pending);await refresh()}catch(e){show('操作失败',e.message)}
};
$('close').onclick=()=>dialog.close();
$('search').oninput=renderRows;
$('refresh').onclick=refresh;
$('logout').onclick=async()=>{try{await api({},'logout')}finally{signedOut();location.reload()}};
document.querySelector('#login form').onsubmit=async e=>{
  e.preventDefault();
  $('error').textContent='';
  try{
    token=(await api({password:$('key').value},'login')).token;
    $('key').value='';
    await refresh();
  }catch(err){$('error').textContent=err.message}
};
$('change').onclick=()=>{
  $('passwordTitle').textContent=$('change').textContent;
  $('currentLabel').textContent=state.passwordSet?'当前密码':'当前访问码';
  $('passwordError').textContent='';
  $('passwordDialog').showModal();
};
$('dismiss').onclick=()=>$('passwordDialog').close();
$('passwordDialog').onclose=()=>$('passwordForm').reset();
$('passwordForm').onsubmit=async e=>{
  e.preventDefault();
  if($('next').value!==$('repeat').value){
    $('passwordError').textContent='两次输入的新密码不一致';return;
  }
  try{
    await api({password:$('current').value,newPassword:$('next').value},'password');
    signedOut();
    $('hint').textContent='管理密码已保存，请使用新密码登录。';
    $('key').focus();
  }catch(err){$(token?'passwordError':'error').textContent=err.message}
};
if(sessionStorage.getItem('panel-restarted')){
  sessionStorage.removeItem('panel-restarted');
  $('hint').textContent='面板已重启，请重新登录。';
}
if(token)refresh();
