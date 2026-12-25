import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync,mkdirSync,unlinkSync,rmdirSync} from 'node:fs';
import {saveFile as save,commitBaseline,withBackupTags,prepareDeploymentPHP} from './panel/deployment.mjs';
import {createServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {coreServices,probe,checkMysql,restoreRefs} from './panel/switch.mjs';
import {snapshotVersions} from './panel/updates.mjs';

const root=process.cwd(), action=process.argv[2];
if(process.getuid?.()!==0||process.env.DNMP_DEPLOY_ROOT!==root||
   !['install','repair','update','check','boot','backup','rollback','status','uninstall'].includes(action))
  throw Error('请使用 sudo bash deploy.sh 运行');
const dir='/var/lib/dnmp', settings='/etc/dnmp/panel.env';
const units=['dnmp-core','dnmp-panel'];
const unit=n=>`/etc/systemd/system/${n}.service`;
const read=p=>existsSync(p)?readFileSync(p,'utf8'):null;
const env={PATH:process.env.PATH,HOME:'/root',DOCKER_HOST:'unix:///var/run/docker.sock'};
function run(bin,args,options={}){
  try{
    return execFileSync(bin,args,{env,encoding:'utf8',timeout:60000,maxBuffer:16*1024*1024,
      stdio:['ignore','pipe','inherit'],...options})?.trim();
  }catch(e){throw Error(`${bin} ${args.slice(0,2).join(' ')} 失败（${e.signal||e.status||e.code}）`)}
}
const docker=(...a)=>run('docker',a);
const compose=(...a)=>docker('compose','--profile','*',...a);
const system=(...a)=>run('systemctl',a,{timeout:660000});
function is(n,state){
  try{system(`is-${state}`,'--quiet',n);return true}catch{return false}
}
function assert(ok,msg){if(!ok)throw Error(msg)}
function minimum(version,major,minor){
  const [,a,b]=version.match(/v?(\d+)\.(\d+)/)||[];
  assert(+a>major||(+a===major&&+b>=minor),`版本 ${version} 低于项目要求 ${major}.${minor}`);
}
const marker=`# DNMP deploy: ${root}\n`;
const unitFiles=()=>Object.fromEntries(units.map(n=>[n,read(unit(n))]));
const previous=unitFiles();
const port=Number(process.env.PANEL_PORT||previous['dnmp-panel']?.match(/^Environment=PANEL_PORT=(\d+)$/m)?.[1]||9876);
function config(){
  const model=JSON.parse(compose('config','--format','json'));
  return {model,targets:coreServices(model.services.php.environment.DB_HOST)};
}
function checkOwner(n,cid){
  const path=docker('inspect','--format','{{index .Config.Labels "com.docker.compose.project.working_dir"}}',cid);
  assert(path===root,`${n} 属于其他工作目录，请检查 COMPOSE_PROJECT_NAME`);
}
function ownedContainer(n){
  const cid=compose('ps','-a','-q',n);
  if(cid)checkOwner(n,cid);
  return cid;
}
const configFiles=['.env','compose.yaml','compose.override.yaml','compose.override.yml'];
const files=()=>Object.fromEntries(configFiles.map(p=>[p,read(p)]));
function baseline(plan,id){
  commitBaseline(dir,JSON.stringify({root,...plan,files:files()}),id,read);
}
const up=['up','-d','--wait','--wait-timeout','420','--no-build'];
function apply(args,input){
  run('docker',['compose','--profile','*',...args],{timeout:1800000,
    stdio:[input?'pipe':'ignore','inherit','inherit'],input});
}
const proxies=['nginx','openresty','tengine'];
async function reloadWeb(running){
  const web=proxies.filter(n=>running.includes(n));
  if(!web.length)return;
  apply(['restart',...web]);
  for(const n of web)await probe(compose('port',n,'80').split(':').at(-1));
}
async function verify(){
  const http=compose('port','nginx','80');
  assert(/^127\.0\.0\.1:\d+$/.test(http),'Nginx 必须绑定本机 IPv4 地址');
  await probe(http.split(':')[1]);
  const args=config().model.services.php.build.args;
  const {verifyPHP,phpQuery,extensionsFor}=await import('./panel/php.mjs');
  const info=JSON.parse(compose('exec','-T','php','php','-r',phpQuery));
  verifyPHP(info,args.PHP_VERSION,extensionsFor(args.PHP_EXTENSIONS));
  apply(['exec','-T','-e',`DNMP_PHP_EXTENSIONS=${extensionsFor(args.PHP_EXTENSIONS).join('-')||'none'}`,'php','php'],readFileSync('tests/check.php'));
  return http;
}
async function ports({model,targets}){
  const seen=new Set();
  const oldPort=Number(previous['dnmp-panel']?.match(/^Environment=PANEL_PORT=(\d+)$/m)?.[1]);
  async function check(p,owned){
    assert(Number.isInteger(p)&&p>0&&p<=65535&&!seen.has(p),`端口重复或无效：${p}`);
    seen.add(p);
    if(owned)return;
    await new Promise((resolve,reject)=>{
      const s=createServer();
      s.once('error',()=>reject(Error(`端口 ${p} 已被占用或不可用`)));
      s.listen(p,'127.0.0.1',()=>s.close(resolve));
    });
  }
  await check(port,oldPort===port&&is('dnmp-panel','active'));
  for(const n of targets){
    const existing=ownedContainer(n);
    for(const p of model.services[n].ports||[]){
      assert(p.host_ip==='127.0.0.1',`${n} 的端口应仅绑定回环地址`);
      const running=existing&&compose('ps','-q',n);
      await check(+p.published,running&&compose('port',n,String(p.target))===`127.0.0.1:${p.published}`);
    }
  }
}
function snapshot(plan){
  const baselineState=JSON.parse(read(`${dir}/current.json`));
  if(baselineState)assert(baselineState.root===root&&baselineState.model.name===plan.model.name,'已有托管项目路径或项目名不同，请先核实');
  const last=action==='backup'?null:baselineState;
  const {model,targets}=structuredClone(last||plan);
  const original=last?.files||files();
  // 面板可在两次部署间独立更新运行版本。
  if(last)original['.env']=snapshotVersions(original['.env'],read('.env'),plan.model.services,(svc,image)=>{
    const cid=ownedContainer(svc);
    if(cid)return docker('inspect','--format','{{.Config.Image}}',cid)===image;
    if(plan.targets.includes(svc))return false;
    try{return !!docker('image','inspect','--format','{{.Id}}',image)}catch{return false}
  });
  const id=randomUUID(),folder=`${dir}/${id}`;
  mkdirSync(folder,{mode:0o700});
  let state;
  try{state=withBackupTags(docker,tagImage=>captureSnapshot(plan,model,targets,original,id,folder,tagImage))}
  catch(error){
    try{rmdirSync(folder)}catch{console.warn(`保留未清理的备份目录：${folder}`)}
    throw error;
  }
  console.log(`配置与镜像备份：${folder}`);
  return state;
}
function captureSnapshot(plan,model,targets,original,id,folder,tagImage){
  const state={root,id,project:model.name,targets,units:previous,active:units.filter(n=>is(n,'active')),
    enabled:units.filter(n=>is(n,'enabled')),settings:read(settings),files:original,running:[],absent:[],images:{}};
  const companions=['supervisor','openresty','tengine'].filter(n=>plan.model.services[n]&&compose('ps','-q',n));
  for(const n of new Set([...targets,...plan.targets,...companions])){
    const cid=ownedContainer(n);
    if(!cid){state.absent.push(n);continue}
    const [status,source,image]=docker('inspect','--format','{{.State.Status}} {{.Config.Image}} {{.Image}}',cid).split(' ');
    assert(['running','created','exited'].includes(status),`${n} 状态 ${status} 无法安全备份`);
    if(status==='running')state.running.push(n);
    const tag=`dnmp-backup:${id}-${n}`;
    assert(model.services[n],`旧配置不存在 ${n}`);
    tagImage(source,image,tag);
    state.images[n]={source,tag,image};
  }
  save(`${folder}/state.json`,JSON.stringify(state));
  return state;
}
async function restore(state){
  const restart=state.active.includes('dnmp-panel')||is('dnmp-panel','active');
  try{
    await restoreSnapshot(state);
  }catch(error){
    if(restart&&!is('dnmp-panel','active')&&existsSync(unit('dnmp-panel'))){
      try{
        system('daemon-reload');
        system('restart','dnmp-panel');
        assert(is('dnmp-panel','active'),'面板未运行');
      }catch(panelError){
        throw Error(`${error.message}；面板恢复失败：${panelError.message}`);
      }
    }
    throw error;
  }
}
async function restoreSnapshot(state){
  assert(state.root===root,'备份目录与本项目不一致');
  const last=JSON.parse(read(`${dir}/current.json`));
  if(last)assert(last.root===root&&last.model.name===state.project,'备份不属于当前托管项目');
  const file=`${dir}/${state.id}/compose.json`;
  const args=['--project-directory',root,'-p',state.project,'-f','compose.yaml'];
  const override=configFiles.slice(2).find(p=>state.files[p]!==null);
  if(override)args.push('-f',override);
  args.push('-f',file);
  const services={};
  const refs=restoreRefs(state.images);
  for(const [name,{tag,image,source}] of Object.entries(state.images)){
    assert(docker('image','inspect','--format','{{.Id}}',tag)===image,`备份镜像失效：${tag}`);
    services[name]={image:refs[name]};
  }
  save(file,JSON.stringify({services}));
  for(const n of [...Object.keys(state.images),...state.absent]){
    const ids=docker('ps','-aq','--filter',`label=com.docker.compose.project=${state.project}`,
      '--filter',`label=com.docker.compose.service=${n}`);
    for(const id of ids.split('\n').filter(Boolean))checkOwner(n,id);
  }
  if(is('dnmp-panel','active'))system('stop','dnmp-panel');
  for(const [name,{tag,image,source}] of Object.entries(state.images)){
    if(refs[name]!==source){
      console.log(`${name} 使用独立恢复镜像 ${tag}`);
      continue;
    }
    let current;
    try{current=docker('image','inspect','--format','{{.Id}}',source)}catch{}
    if(current!==image)docker('image','tag',tag,source);
    assert(docker('image','inspect','--format','{{.Id}}',source)===image,`${source} 标签恢复失败`);
  }
  for(const p of configFiles){
    if(state.files[p]!==null)save(p,state.files[p]);
    else if(existsSync(p)){
      save(`${file}.${p}.${randomUUID()}.displaced`,read(p));
      unlinkSync(p);
    }
  }
  if(state.settings!==null)save(settings,state.settings);
  for(const n of units){
    if(!state.enabled.includes(n)&&existsSync(unit(n)))system('disable',n);
    if(state.units[n]!==null)save(unit(n),state.units[n],0o644);
    else if(existsSync(unit(n)))unlinkSync(unit(n));
  }
  system('daemon-reload');
  for(const n of state.enabled)system('enable',n);
  if(state.images.mysql)checkMysql(JSON.parse(compose(...args,'config','--format','json')));
  if(state.absent.length&&action!=='rollback')apply([...args,'rm','-s','-f',...state.absent]);
  const stopped=Object.keys(state.images).filter(n=>!state.running.includes(n));
  if(stopped.length)apply([...args,'up','--no-start','--no-deps','--force-recreate','--no-build','--pull','never',...stopped]);
  if(state.running.length)apply([...args,...up,'--no-deps','--pull','never',...state.running]);
  for(const [n,{image}] of Object.entries(state.images)){
    const cid=compose(...args,'ps','-a','-q',n);
    assert(cid&&docker('inspect','--format','{{.Image}}',cid)===image,`${n} 原镜像恢复失败`);
    const status=docker('inspect','--format','{{.State.Status}}',cid);
    assert(state.running.includes(n)?status==='running':['created','exited'].includes(status),`${n} 启停状态恢复失败`);
  }
  if(state.running.includes('php'))await reloadWeb(state.running);
  if(state.active.includes('dnmp-panel'))system('restart','dnmp-panel');
  const restored=config();
  if(state.targets.every(n=>state.running.includes(n))){
    await verify();
    if(state.active.includes('dnmp-panel')){
      const oldPort=state.units['dnmp-panel'].match(/^Environment=PANEL_PORT=(\d+)$/m)?.[1];
      await verifyPanel(restored,oldPort);
    }
  }
  if(action==='rollback')baseline(restored);
  console.log('已恢复备份的配置、核心镜像及面板服务；未还原数据库内容。');
}
function writeUnits(){
  const service=(name,body)=>save(unit(name),`${marker}[Unit]
Description=${name}
After=docker.service${name==='dnmp-panel'?' dnmp-core.service':''}
Wants=docker.service
[Service]
WorkingDirectory=${root}
Environment=DOCKER_HOST=unix:///var/run/docker.sock
Environment=PATH=${process.env.PATH}
${body}
[Install]
WantedBy=multi-user.target
`,0o644);
  service('dnmp-core',`Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/bash ${root}/deploy.sh boot
TimeoutStartSec=600`);
  service('dnmp-panel',`Environment=PANEL_PORT=${port}
Environment=DNMP_MANAGED=1
EnvironmentFile=${settings}
ExecStart=${process.execPath} ${root}/panel/server.mjs
Restart=on-failure
RestartSec=5`);
  system('daemon-reload');
  system('enable',...units);
  system('restart','dnmp-panel');
}
async function verifyPanel({targets,model},panelPort=port){
  const token=read(settings)?.match(/^PANEL_TOKEN=([\w-]{24,128})$/m)?.[1];
  assert(token,'面板访问码配置无效');
  for(let i=0;i<6;i++){
    try{
      const res=await fetch(`http://127.0.0.1:${panelPort}/api/status`,{redirect:'error',
        headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000)});
      const data=await res.json();
      if(res.ok&&!data.offline&&data.project===model.name&&JSON.stringify(data.core)===JSON.stringify(targets)&&
        targets.every(n=>data.services[n]?.state==='running')&&
        ['php','nginx'].every(n=>data.services[n].version===data.selected[n])&&is('dnmp-panel','active'))return;
    }catch{}
    await sleep(1000);
  }
  throw Error('面板认证、Docker 状态或版本检查失败');
}
async function main(){
  if(action!=='check')mkdirSync(dir,{recursive:true,mode:0o700});
  if(action==='uninstall'){
    for(const n of units)if(previous[n]?.startsWith(marker)){
      system('disable','--now',n);unlinkSync(unit(n));
    }
    system('daemon-reload');
    console.log('已移除托管服务，容器、配置、数据卷和依赖均保留');return;
  }
  if(action==='status'){
    console.log(compose('ps','-a'));
    for(const n of units)console.log(n,is(n,'active')?'active':'inactive',is(n,'enabled')?'enabled':'disabled');
    return;
  }
  if(action==='rollback'){
    const id=read(`${dir}/latest`);
    assert(/^[a-f0-9-]{36}$/.test(id),'没有可用备份');
    await restore(JSON.parse(read(`${dir}/${id}/state.json`)));return;
  }
  minimum(docker('version','--format','{{.Server.Version}}'),24,0);
  minimum(docker('compose','version','--short'),2,24);
  const plan=config();
  if(plan.targets.includes('mysql'))checkMysql(plan.model);
  if(action==='boot'){
    for(const n of plan.targets)ownedContainer(n);
    apply([...up,'--no-recreate',...plan.targets]);await verify();return;
  }
  if(action==='backup'){save(`${dir}/latest`,snapshot(plan).id);return}
  await ports(plan);
  if(action==='check'){console.log('部署预检通过');return}
  console.log('3/4 构建并验证核心容器');
  let state;
  try{
    const {recipe,phpQuery,verifyPHP,extensionsFor,legacyBuildArgs}=await import('./panel/php.mjs');
    const php=plan.model.services.php,build=php.build.args;
    const validate=image=>{
      const info=JSON.parse(docker('run','--rm','--pull','never','--network','none',image,'php','-r',phpQuery));
      verifyPHP(info,build.PHP_VERSION,extensionsFor(build.PHP_EXTENSIONS));
    };
    const staged=(args,vars)=>{
      const options={env:{...env,...vars}};
      if(args[0]==='build'){
        args=['build','--build-arg',`DNMP_RECIPE=${recipe()}`,...legacyBuildArgs,...args.slice(1)];
        Object.assign(options,{timeout:1800000,stdio:['ignore','inherit','inherit']});
      }
      return run('docker',['compose','--profile','*',...args],options);
    };
    const expected=await prepareDeploymentPHP({
      plan,config,validate,rebuild:action==='update',run:staged,engine:args=>docker(...args),
      begin(){
        state=snapshot(plan);
        if(state.active.includes('dnmp-panel'))system('stop','dnmp-panel');
      }
    });
    const targets=[...plan.targets];
    if(state.running.includes('supervisor'))targets.push('supervisor');
    apply([...up,...targets]);
    const image=n=>docker('inspect','--format','{{.Image}}',ownedContainer(n));
    assert(image('php')===expected,'PHP 容器未使用本次校验的镜像');
    if(targets.includes('supervisor'))assert(expected===image('supervisor'),'Supervisor 与 PHP 镜像不一致');
    await reloadWeb([...state.running,'nginx']);
    const http=await verify();
    console.log('4/4 配置并验证面板');
    writeUnits();
    await verifyPanel(plan);
    baseline(plan,Object.keys(state.images).length||state.units['dnmp-core']?state.id:undefined);
    console.log(`网站：http://${http}/  面板：http://127.0.0.1:${port}/
查看访问码：sudo cat ${settings}
本机建立隧道：ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} 用户名@服务器地址`);
  }catch(error){
    if(!state)throw error;
    console.error(error.message,'尝试恢复备份');
    await restore(state);throw error;
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
