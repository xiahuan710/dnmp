import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {acquireDeploymentLock} from './deployment.mjs';
import {randomBytes,createHmac} from 'node:crypto';
import {readFile, writeFile, rename, unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {fileURLToPath} from 'node:url';
import {switchVersion,coreServices,preparePHP,buildPHP,updateSetting,checkMysql,checkWorkerImage} from './switch.mjs';
import {createAuth} from './auth.mjs';
import {checkUpdates,updateService} from './updates.mjs';
import {siteManager} from './sites.mjs';
import {adoptedSites} from './adopt-sites.mjs';
import {adoptedImages,adoptedDefaults,backupMysql} from './adopt-images.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {defaults,optional,required,extensionsFor,phpQuery,verifyPHP,recipe,legacyCompose,legacyBuildArgs} from './php.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const envFile = resolve(root, '.env');
const port = Number(process.env.PANEL_PORT || 9876);
const managed=process.env.DNMP_MANAGED==='1';
const deploymentBusy={error:'部署任务正在运行或无法获取锁'};
const token = process.env.PANEL_TOKEN || randomBytes(24).toString('hex');
if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[\w-]{24,128}$/.test(token))
  throw Error('请检查 PANEL_PORT 和 PANEL_TOKEN（24–128 位字母、数字、下划线或短横线）');
const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const auth=await createAuth(resolve(root,'.env.panel-password'),token);
const versions = JSON.parse(await readFile(new URL('versions.json',import.meta.url)));
let offers;
async function updates(){
  const text=await readEnv(),id=revision(text);
  const selected=adopted?{php:await actual('php'),nginx:await actual('nginx')}:config(text);
  const model=adopted?{services:{php:{build:{args:{PHP_VERSION:selected.php}}},nginx:{image:`nginx:${selected.nginx}-alpine`}}}:JSON.parse(await compose(['config','--format','json']));
  const rows=await checkUpdates(model,selected,undefined,adopted?'-fpm-alpine':undefined);
  if(adopted){
    delete rows.supervisor;delete rows.tengine;delete rows.nginx.previous;
    rows.mysql={message:'沿用生产 MySQL 数据目录，独立维护'};
  }
  if(id!==revision(await readEnv()))throw Error('配置已变化，请重新检测');
  offers={revision:id,rows,until:Date.now()+600000};
  return offers;
}
const adopted=process.env.DNMP_ADOPT_FILE ? JSON.parse(await readFile(process.env.DNMP_ADOPT_FILE,'utf8')) : null;
const groups = adopted ? {'原有服务':Object.keys(adopted)} : {
  '网站服务':['nginx','php','openresty','tengine','node','supervisor'],
  '数据库':['mysql','mariadb','mongodb'],
  '缓存与队列':['redis','memcached','rabbitmq'],
  '管理工具':['phpmyadmin','phpmyadmin-web','phpredisadmin','mongo-express'],
  '日志与搜索':['elasticsearch','kibana','logstash']
};
const names = Object.values(groups).flat();
const revisionKey=randomBytes(32);
const revision=text=>createHmac('sha256',revisionKey).update(text).digest('hex');
function selectedExtensions(text){
  return legacyCompose?defaults:extensionsFor(parseEnv(text).PHP_EXTENSIONS);
}
async function phpInfo(){
  if(adopted)return JSON.parse(await existingExec('php',['php','-r',phpQuery]));
  return JSON.parse(await compose(['exec','-T','php','php','-r',phpQuery]));
}
const engine=args=>docker(args,{},true);
function imageTools(text){
  const stamp=recipe();
  return {engine,
    run:(args,env)=>compose(args[0]==='build'?
      ['build','--build-arg',`DNMP_RECIPE=${stamp}`,...legacyBuildArgs,...args.slice(1)]:args,env,true),
    async validate(image){
      job.stage='核对 PHP 版本和扩展';
      const label=await engine(['image','inspect','--format','{{index .Config.Labels "dnmp.php.recipe"}}',image]);
      const info=JSON.parse(await engine(['run','--rm','--pull','never','--network','none',image,'php','-r',phpQuery]));
      verifyPHP(info,config(text).php,selectedExtensions(text));
      if(label!==stamp)job.notice='镜像构建信息缺失或已变化，实际版本和扩展匹配。如需更新，请勾选强制重新编译。';
    }};
}
async function project(start){
  if(adopted)return {project:'原地接管',core:['mysql','php','nginx'],catalog:{}};
  const raw=await compose(['config','--format','json']);
  let model;
  try{model=JSON.parse(raw)}catch{throw Error('无法解析 Compose 配置')}
  const core=coreServices(model.services.php.environment.DB_HOST);
  if(start==='mysql'||(start==='core'&&core.includes('mysql')))checkMysql(model);
  const catalog=Object.fromEntries(names.filter(n=>model.services[n]).map(n=>{
    const svc=model.services[n];
    return [n,{image:svc.image||`${model.name}-${n}`,build:!!svc.build&&['php','tengine'].includes(n),
      needsPHP:!!svc.depends_on?.php}];
  }));
  return {project:model.name,core,catalog};
}
let job = null;
const baseEnv = {...process.env};
for (const key of ['PHP_VERSION','PHP_EXTENSIONS','DNMP_PHP_STAGE','NGINX_VERSION','PANEL_TOKEN','COMPOSE_FILE']) delete baseEnv[key];
const readEnv = () => readFile(envFile,'utf8');
function setting(text,key,fallback) {
  const entries=[...text.matchAll(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=(.*)$`,'gm'))];
  if(!entries.length)return fallback;
  const value=entries[0][1].trim().match(/^(["']?)([\d.]+)\1(?:\s+#.*)?$/);
  if(entries.length!==1||!value)throw Error(`请在 .env 中为 ${key} 指定唯一的版本号`);
  return value[2];
}
function config(text) {
  return Object.fromEntries(Object.entries(versions).map(([name,list]) =>
    [name,setting(text,name.toUpperCase()+'_VERSION',list[0])]));
}
const compose=(args,env,progress)=>docker(['compose','--profile','*',...args],env,progress);
function docker(args, overrides={}, progress=false) {
  return new Promise((ok,fail)=>{
    const task=progress?job:null;
    if(task?.cancelled&&!task.recovering)return fail(Error('操作已取消'));
    const child=spawn('docker',args,{
      cwd:root,env:{...baseEnv,...overrides},windowsHide:true,shell:false,detached:process.platform!=='win32'
    });
    let reason;
    function stop(message){
      if(reason||!child.pid)return;
      reason=message;
      if(process.platform==='win32')spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true}).on('error',()=>child.kill());
      else try{process.kill(-child.pid,'SIGKILL')}catch{child.kill()}
    }
    if(task)task.stop=stop;
    let timeout=progress?300000:15000;
    if(progress&&(args[3]==='build'||args[0]==='build'))timeout=1800000;
    if(progress&&args[3]==='up'&&args.includes('mariadb'))timeout=480000;
    const timer=setTimeout(()=>stop('Docker 命令超时'),timeout);
    let output='', errors='';
    child.stdout.setEncoding('utf8').on('data',s=>{output=(output+s).slice(-1048576)});
    child.stderr.setEncoding('utf8').on('data',s=>{
      if(args[0]==='logs')output=(output+s).slice(-1048576);
      errors=(errors+s).slice(-4096);
    });
    if(progress) for(const stream of [child.stdout,child.stderr]) stream.on('data',s=>{
      task.detail=(task.detail+s).slice(-5000);
    });
    child.on('error',e=>fail(Error(e.code==='ENOENT'?'未找到 Docker CLI，请在安装 Docker Compose 的主机启动面板。':e.message)));
    child.on('close',code=>{
      clearTimeout(timer);
      if(task)delete task.stop;
      if(reason)return fail(Error(reason));
      code===0?ok((args.includes('nginx')&&args.includes('-v')?output+errors:output).trim()):fail(Error(errors.trim()||`Docker 返回 ${code}`));
    });
  });
}
async function inventory() {
  if(adopted){
    const format='{{.Id}}|{{.Name}}|{{.Config.Image}}|{{.State.Status}}|{{with index .State "Health"}}{{.Status}}{{end}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|{{json .NetworkSettings.Ports}}';
    const rows=(await docker(['inspect','--type','container','--format',format,...Object.values(adopted).map(c=>c.name)])).split('\n');
    return rows.map(line=>{
      const [id,path,image,state,health,project,source,dir,bindings]=line.split('|');
      const name=path.slice(1),service=names.find(n=>adopted[n].name===name);
      const spec=adopted[service];
      if(!spec||spec.project!==project||spec.service!==source||spec.dir!==dir)throw Error(`容器归属不符：${name}`);
      const pairs=Object.entries(JSON.parse(bindings)||{}).flatMap(([dest,list])=>(list||[]).map(p=>[p.HostPort,dest]));
      return {id,name,service,image,state,health,ports:pairs.map(([p])=>p),mappings:pairs.map(([p,d])=>`${p} → ${d}`)};
    });
  }
  const raw=await compose(['ps','-a','--no-trunc','--format','json']);
  const rows=raw.startsWith('[')?JSON.parse(raw):raw.split('\n').filter(Boolean).map(s=>JSON.parse(s));
  return rows.filter(r=>names.includes(r.Service)&&!/(?:^|,)com\.docker\.compose\.oneoff=true(?:,|$)/i.test(r.Labels)).map(r=>({
    name:r.Name,service:r.Service,status:r.Status,
    mappings:[...new Set((r.Publishers||[]).filter(p=>p.PublishedPort).map(p=>`${p.PublishedPort} → ${p.TargetPort}/${p.Protocol}`))],
    id:r.ID,state:r.State,health:r.Health,image:r.Image,port:r.Publishers?.find(p=>p.TargetPort===80)?.PublishedPort,ports:[...new Set((r.Publishers||[]).map(p=>p.PublishedPort).filter(Boolean))]
  }));
}
const byService=rows=>Object.fromEntries(rows.map(r=>[r.service,r]));
const inspect=async()=>byService(await inventory());
const images=adopted&&adoptedImages(adopted,docker,inspect,actual);
async function save(text,next) {
  const tmp=envFile+'.panel-'+randomBytes(6).toString('hex');
  await writeFile(tmp,next,{flag:'wx',mode:0o600});
  try {
    if(await readEnv()!==text) throw Error('.env 已被其他程序修改，未覆盖');
    await rename(tmp,envFile);
  } finally {await unlink(tmp).catch(()=>{})}
}
async function change(name,value,extensions) {
  const text=await readEnv(), old=config(text)[name], key=name.toUpperCase()+'_VERSION';
  if(job.revision!==revision(text))throw Error('配置已变化，请刷新面板重新确认');
  if(!versions[name].some(v=>v.split('.').slice(0,2).join('.')===old.split('.').slice(0,2).join('.')))
    throw Error('当前版本不在可回退范围，请先检查 .env');
  let next=updateSetting(text,key,value);
  const buildEnv={};
  if(name==='php'){
    buildEnv.DNMP_PHP_STAGE=versions.php.includes(value)?'':'modern';
    next=updateSetting(next,'DNMP_PHP_STAGE',buildEnv.DNMP_PHP_STAGE);
  }
  if(extensions){
    const list=optional.filter(n=>extensions.includes(n)).join('-');
    buildEnv.PHP_EXTENSIONS=list===defaults.join('-')?'':list||'none';
    if(legacyCompose&&buildEnv.PHP_EXTENSIONS)throw Error('旧版 compose.yaml 不支持自选扩展，请先升级项目配置');
    next=updateSetting(next,'PHP_EXTENSIONS',buildEnv.PHP_EXTENSIONS);
  }
  return switchVersion({name,value,old,key,job,inspect,actual,buildEnv,
    ...imageTools(next),
    commit:async()=>{
      if(name==='php'){
        verifyPHP(await phpInfo(),value,selectedExtensions(next));
        if(job.cancelled)throw Error('操作已取消');
      }
      await save(text,next);
    }});
}
async function existingExec(name,args){
  const item=(await inspect())[name];
  return docker(['exec',item.id,...args]);
}
async function actual(name){
  const cmd=name==='nginx'?['nginx','-v']:['php','-r','echo PHP_VERSION;'];
  const result=adopted?await existingExec(name,cmd):await compose(['exec','-T',name,...cmd]);
  return name==='nginx'?result.match(/nginx\/([\d.]+)/)?.[1]:result;
}
const lifecycle={containerStart:'start',containerStop:'stop',containerRestart:'restart',resume:'unpause'};
const containerActions=[...Object.keys(lifecycle),'build','buildStart','createStart','containerLogs'];
async function target(name,value){
  const rows=(await inventory()).filter(r=>r.service===name);
  const item=rows.find(r=>r.id===value);
  if(value===''&&!rows.length)return;
  if(!item)throw Error('容器已变化，请刷新后重试');
  const owner=await docker(['inspect','--format','{{index .Config.Labels "com.docker.compose.project.working_dir"}}',item.id]);
  if(!owner||resolve(owner)!==resolve(adopted?adopted[name].dir:root))throw Error('容器属于其他项目目录');
  return item;
}
async function checkWorkerStart(id){
  const {php,supervisor}=await inspect();
  if(!supervisor||id&&supervisor.id!==id)throw Error('Supervisor 容器已变化，请刷新后重试');
  if(!php)throw Error('请先在组件管理中启动 PHP');
  await checkWorkerImage(engine,php.id,supervisor.id);
}
async function manage(action,name,value){
  const item=await target(name,value);
  if(Object.hasOwn(lifecycle,action)){
    if(!item)throw Error('容器不存在');
    const cmd=lifecycle[action];
    if(name==='mysql'&&cmd!=='stop')await project(name);
    if(name==='supervisor'&&cmd!=='stop')await checkWorkerStart(item.id);
    await engine(['container',cmd,item.id]);
    const status=await engine(['inspect','--format','{{.State.Status}}',item.id]);
    if(cmd==='stop'?status!=='exited':status!=='running')throw Error(`操作后容器状态为 ${status}，请检查日志`);
    return;
  }
  const {catalog}=await project(name);
  if(!catalog[name])throw Error('项目未配置此服务');
  if(action==='buildStart'&&catalog[name].needsPHP&&(await inspect()).php?.state!=='running')
    throw Error('请先启动 PHP，再构建并启动此容器');
  if(action==='createStart'){
    if(item)throw Error('容器已存在');
    return execute('start',name);
  }
  if(!catalog[name].build)throw Error('该组件使用预构建镜像');
  const text=await readEnv();
  if(revision(text)!==job.revision)throw Error('配置已变化，请刷新后重试');
  job.stage='构建镜像';
  if(name==='php'){
    if(action==='buildStart'){
      job.rebuild=true;
      return change(name,config(text).php);
    }
    const tools=imageTools(text);
    return buildPHP(job,tools.run,engine,{},tools.validate,catalog.php.image,async()=>{
      if(revision(await readEnv())!==job.revision)throw Error('配置已变化，请刷新后重试');
      await target(name,value);
    });
  }
  await compose(['build',name],{},true);
  if(action==='buildStart'){
    await target(name,value);
    if(revision(await readEnv())!==job.revision)throw Error('配置已变化，请刷新后重试');
    job.stage='重建并启动容器';
    await compose(['up','-d','--wait','--wait-timeout','180','--force-recreate','--no-deps','--no-build',name],{},true);
  }
}
async function reloadWeb(expected){
  const exec=(...args)=>adopted?existingExec('nginx',args):compose(['exec','-T','nginx',...args]);
  await exec('nginx','-t');
  const workers=()=>exec('cat','/proc/1/task/1/children');
  const previous=adopted?(await workers()).split(/\s+/):[];
  await exec('nginx','-s','reload');
  if(adopted){
    for(let i=0;i<20;i++){
      await delay(200);
      if((await workers()).split(/\s+/).some(pid=>pid&&!previous.includes(pid)))return;
    }
    throw Error('未检测到新 Nginx 工作进程');
  }
  if(expected){
    for(let i=0;i<15;i++){
      await delay(200);
      if(await exec('wget','-T','2','-qO-','http://127.0.0.1:18991/').catch(()=>'')===expected)return;
    }
    throw Error('未确认 Nginx 加载新配置');
  }
}
const websites=adopted?adoptedSites({base:resolve(adopted.nginx.dir,'services/nginx/conf.d'),
  web:'/home/www/web',php:adopted.php.name,backup:resolve(root,'data/original-sites'),reload:reloadWeb}):siteManager(root,reloadWeb);
async function execute(action,name,value,offer,site) {
  if(adopted&&action==='backupMysql')return backupMysql((await inspect()).mysql.id,job);
  if(adopted&&['switch','update','build','buildStart'].includes(action)){
    const build=action.startsWith('build');
    if(build){await target(name,value);job.rebuild=true}
    if(offer&&action==='update'&&offer.current!==await actual(name))throw Error('运行版本已变化，请重新检测');
    offers=undefined;
    return images.change(name,build?await actual(name):value,job.extensions,job,action==='build');
  }
  if(adopted&&action!=='site'&&!containerActions.includes(action)){
    if(name==='core'){
      const rows=await inspect();
      const list=action==='stop'?['nginx','php','mysql']:['mysql','php','nginx'];
      for(const n of list){
        if((action==='start')===(rows[n].state==='running'))continue;
        await manage(action==='start'?'containerStart':'containerStop',n,rows[n].id);
      }
      return;
    }
    const item=(await inspect())[name];
    return manage({start:'containerStart',stop:'containerStop',restart:'containerRestart'}[action],name,item.id);
  }
  if(action==='site'){
    job.committing=true;
    job.stage='检查并加载网站配置';
    const current=(await inspect()).nginx;
    if(current?.state!=='running')throw Error('请先启动 Nginx');
    await target('nginx',current.id);
    const port=current.mappings.find(p=>p.includes(' → 443/'))?.split(' ')[0];
    if(!port)throw Error('请按新版 Compose 配置重新创建 PHP 和 Nginx 后再管理网站');
    if(adopted)return websites.change(site,Number(port));
    await compose(['exec','-T','nginx','test','-f','/etc/nginx/conf.d/managed.conf']);
    if(site.mode==='php'&&!site.remove&&site.enabled!==false)
      await compose(['exec','-T','php','test','-d','/srv/sites']).catch(()=>{throw Error('请按新版 Compose 配置创建并启动 PHP 容器')});
    return websites.change(site,Number(port));
  }
  if(containerActions.includes(action))return manage(action,name,value);
  if(action==='update'){
    if(Object.hasOwn(versions,name))return change(name,value,job.extensions);
    const text=await readEnv();
    if(job.revision!==revision(text))throw Error('配置已变化，请重新检测');
    return updateService({name,offer,job,compose,inspect,text,save,engine,environment:baseEnv});
  }
  if(action==='switch') return change(name,value,job.extensions);
  const targets=name==='core'?(await project(action==='stop'?null:name)).core:[name];
  if(action!=='stop'&&name==='mysql')await project(name);
  if(action==='start'&&targets.some(n=>['supervisor','php','nginx','openresty','tengine'].includes(n))){
    const {run,validate}=imageTools(await readEnv());
    await preparePHP(job,run,engine,{},validate);
    job.stage='启动服务';
  }
  if(action==='start') return compose(['up','-d','--wait','--wait-timeout',targets.includes('mariadb')?'420':'180',...targets],{},true);
  if(action==='stop') return compose(['stop',...targets],{},true);
  if(name==='supervisor')await checkWorkerStart();
  return compose(['restart',...targets],{},true);
}
let statusCache;
async function loadStatus(){
  const data={groups,versions,services:{},selected:{},project:'DNMP',adopted:!!adopted};
  try {
    const env=await readEnv();
    data.revision=revision(env);
    data.selected=config(env);
    data.extensions={optional,required,selected:selectedExtensions(env),legacyCompose};
    const [resolved,containers]=await Promise.all([project(),inventory()]);
    const services=byService(containers);
    Object.assign(data,resolved,{services,containers});
    if(adopted){
      data.selected={};
      data.extensions.selected=(await images.state()).php?.extensions||adoptedDefaults;
      for(const n of ['php','nginx'])data.catalog[n]={image:services[n].image,build:true};
      try{
        data.websites=await websites.list();
        data.domains=[...new Set(data.websites.sites.flatMap(s=>s.domains))].sort();
      }catch{data.siteError='无法读取原有 Nginx 配置'}
    }else try{data.websites=await websites.list()}catch{data.siteError='无法读取网站配置，请检查 data/sites/websites.conf'}
    await Promise.all(Object.keys(versions).filter(n=>services[n]?.state==='running').map(async n=>{
      if(n==='php'){
        const [version,installed]=await phpInfo().catch(()=>[null,null]);
        services.php.version=version;
        data.extensions.installed=installed;
      }else services[n].version=await actual(n).catch(()=>null);
    }));
    if(adopted)for(const n of Object.keys(versions))data.selected[n]=services[n]?.version;
  }catch(e){data.offline=e.code==='ENOENT'?'请先执行 node init.mjs 初始化 .env':e.message}
  return data;
}
const files={'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
const instance=randomBytes(16).toString('hex');
let restarting=false;
const server=createServer(async(req,res)=>{
  function send(status,data,mime='application/json') {
    res.writeHead(status,{'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
    res.end(mime==='application/json'?JSON.stringify(data):data);
  }
  try {
    const {host,origin,authorization}=req.headers;
    if(!hosts.includes(host)||(origin&&origin!==`http://${host}`)) return send(403,{error:'来源不受信任'});
    if(req.method==='GET'&&req.url==='/api/instance')return send(200,{instance});
    if(restarting)return send(503,{error:'面板正在重启'});
    if(req.method==='GET'&&Object.hasOwn(files,req.url)){
      const [file,mime]=files[req.url];
      return send(200,await readFile(new URL(file,import.meta.url)),mime);
    }
    const key=authorization?.startsWith('Bearer ')?authorization.slice(7):'';
    if(req.method==='POST'&&['/api/login','/api/password','/api/logout'].includes(req.url)){
      let text='';
      req.setEncoding('utf8');
      for await(const part of req){text+=part;if(text.length>4096)return send(413,{error:'请求过长'})}
      let body;
      try{body=JSON.parse(text)}catch{return send(400,{error:'请求格式错误'})}
      if(restarting)return send(503,{error:'面板正在重启'});
      if(managed&&req.url==='/api/password'&&auth.valid(key)){
        const release=acquireDeploymentLock();
        if(!release)return send(409,deploymentBusy);
        try{return await auth.handle('password',key,body,send)}
        finally{release()}
      }
      return await auth.handle(req.url.slice(5),key,body,send);
    }
    const probe=managed&&key===token&&req.method==='GET'&&req.url==='/api/status';
    if(!probe&&!auth.valid(key)) return send(401,{error:'请重新登录'});
    if(req.method==='POST'&&req.url==='/api/restart'){
      if(job?.busy||auth.busy)return send(409,{error:'请等待当前任务或账号操作结束后重启面板'});
      // 托管面板由 systemd 重新拉起，锁随本进程退出由内核释放。
      if(managed&&!acquireDeploymentLock())return send(409,deploymentBusy);
      let child;
      if(!managed){
        // 新进程加载完模块再交接端口，避免代码加载失败导致面板停机。
        child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--handoff'],{
          cwd:root,env:{...process.env,PANEL_TOKEN:token},detached:true,windowsHide:true,
          stdio:['ignore','ignore','ignore','ipc']
        });
        restarting=true;
        const ready=await new Promise(resolve=>{
          const timeout=setTimeout(()=>resolve(false),10000);
          const done=ok=>{clearTimeout(timeout);resolve(ok)};
          child.once('message',msg=>done(msg==='ready'));
          child.once('error',()=>done(false));
          child.once('exit',()=>done(false));
        });
        if(!ready||!child.connected){
          restarting=false;
          if(child.exitCode===null&&child.signalCode===null)child.kill();
          return send(500,{error:'新版面板启动检查失败，原面板仍在运行'});
        }
      }
      restarting=true;
      const handoff=()=>{
        server.close();
        // Linux 安装脚本的 systemd 单元使用 Restart=on-failure。
        if(managed)process.exit(75);
        let settled=false;
        const recover=()=>{
          if(settled)return;
          settled=true;
          clearTimeout(timeout);
          restarting=false;
          console.error('新面板未接管端口，恢复原面板');
          listen();
        };
        const timeout=setTimeout(()=>child.kill('SIGKILL'),10000);
        child.once('exit',recover);
        child.once('message',msg=>{
          if(settled||msg!=='listening')return;
          settled=true;
          clearTimeout(timeout);
          process.exit(0);
        });
        if(!child.connected)return recover();
        child.send('listen',err=>{if(err)recover()});
      };
      if(res.destroyed)return handoff();
      res.once('close',handoff);
      return send(202,{instance});
    }
    if(req.method==='GET'&&req.url==='/api/updates')return send(200,await updates());
    if(req.method==='GET'&&req.url==='/api/status'){
      // 查询 Docker 期间任务可能完成，不能把旧容器状态和已完成的新任务状态一起返回。
      const current=job;
      const snapshot=current?{...current,stop:undefined}:null;
      if(probe||!statusCache||statusCache.job!==current||statusCache.until<=Date.now()){
        const entry={job:current,until:Infinity,result:loadStatus()};
        statusCache=entry;
        entry.result.then(()=>{entry.until=Date.now()+(current?.busy?2000:1000)});
      }
      return send(200,{...await statusCache.result,job:snapshot,passwordSet:auth.configured});
    }
    if(req.method!=='POST'||req.url!=='/api/action') return send(404,{error:'未知请求'});
    let body='';
    req.setEncoding('utf8');
    for await(const part of req){body+=part;if(body.length>131072)return send(413,{error:'请求过长，证书和私钥合计请小于 120 KB'})}
    const {action,name,value,extensions,rebuild=false,revision:submitted,site}=JSON.parse(body);
    if(action==='site'&&(name!=='nginx'||value!==undefined||!site))return send(400,{error:'网站请求无效'});
    if(typeof rebuild!=='boolean'||(rebuild&&(!['switch','update'].includes(action)||name!=='php')))
      return send(400,{error:'无效的重新编译请求'});
    if(extensions!==undefined&&(name!=='php'||!['switch','update'].includes(action)||!Array.isArray(extensions)||
       new Set(extensions).size!==extensions.length||extensions.some(n=>!optional.includes(n))))
      return send(400,{error:'无效的 PHP 扩展选择'});
    if(action==='cancel'){
      if(!job?.busy||job.recovering||job.committing||job.time!==value)return send(409,{error:'任务已结束或正在恢复'});
      job.cancelled=true;
      job.stop?.('操作已取消');
      return send(202,job);
    }
    if(!names.includes(name)&&name!=='core') return send(400,{error:'未知服务'});
    if(adopted){
      const allowed=name==='core'?['start','stop']:['site','start','stop','restart','logs','containerLogs',...Object.keys(lifecycle)];
      if(['php','nginx'].includes(name))allowed.push('switch','update','build','buildStart');
      if(name==='mysql')allowed.push('backupMysql');
      if(!allowed.includes(action))return send(409,{error:'不支持此接管操作'});
      if(action==='logs')return send(200,{text:await docker(['logs','--tail','100',(await inspect())[name].id])});
    }
    const containerAction=containerActions.includes(action);
    if(containerAction){
      if(name==='core'||typeof value!=='string'||(value!==''&&!/^[a-f0-9]{64}$/.test(value))||
         (['build','buildStart'].includes(action)&&!(adopted?['php','nginx']:['php','tengine']).includes(name))||
         (action==='createStart'&&value!==''))return send(400,{error:'无效容器操作'});
      if(action==='containerLogs'){
        const item=await target(name,value);
        if(!item)return send(404,{error:'容器不存在'});
        return send(200,{text:await docker(['logs','--tail','100',item.id])});
      }
    }
    if(action==='logs'&&name!=='core') return send(200,{text:await compose(['logs','--no-color','--tail','100',name])});
    const offer=offers?.rows[name];
    if(action==='update'&&(!offer?.value||offer.value!==value||offers.revision!==submitted||offers.until<=Date.now()))
      return send(409,{error:'更新信息已失效，请重新检测'});
    if((!containerAction&&!(adopted&&action==='backupMysql')&&!['start','stop','restart','switch','update','site'].includes(action))||
       (action==='switch'&&(!Object.hasOwn(versions,name)||(!versions[name].includes(value)&&value!==(adopted?await actual(name):config(await readEnv())[name]))))) return send(400,{error:'无效操作或版本'});
    if(job?.busy) return send(409,{error:'已有操作正在执行'});
    if((containerAction||['switch','update','site'].includes(action))&&(typeof submitted!=='string'||submitted!==revision(await readEnv()))){
      statusCache=null;
      return send(409,{error:'配置已变化，请刷新面板重新确认'});
    }
    if(job?.busy)return send(409,{error:'已有操作正在执行'});
    if(restarting)return send(503,{error:'面板正在重启'});
    const release=managed?acquireDeploymentLock():undefined;
    if(managed&&!release)return send(409,deploymentBusy);
    job={name,action,value,extensions,rebuild,revision:submitted,busy:true,stage:'执行中',detail:'',time:Date.now()};
    execute(action,name,value,offer,site).then(()=>{job.stage='已完成'},e=>{job.stage='执行失败';job.error=e.message})
      .finally(()=>{release?.();job.busy=false;statusCache=null});
    send(202,job);
  }catch(e){send(400,{error:e.message})}
}).on('error',error=>{
  if(error.code!=='EADDRINUSE')throw error;
  console.error(`端口 ${port} 已被占用，请设置 PANEL_PORT 后重新启动面板。`);
  process.exitCode=1;
});
const listen=()=>server.listen(port,'127.0.0.1',()=>{
  if(process.argv[2]==='--handoff'&&process.connected)
    process.send('listening',()=>{if(process.connected)process.disconnect()});
  console.log(`DNMP 面板 http://127.0.0.1:${port}`);
  if(auth.configured) console.log('请使用已设置的管理密码登录');
  else if(!process.env.PANEL_TOKEN) console.log(`访问码：${token}`);
});
if(process.argv[2]==='--handoff'&&process.send){
  process.once('message',msg=>{
    if(msg!=='listen')process.exit(1);
    listen();
  });
  process.send('ready');
}else listen();
