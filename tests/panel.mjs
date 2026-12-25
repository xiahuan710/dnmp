import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {readFile,writeFile,cp,mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {parseEnv} from 'node:util';
import {resolve} from 'node:path';

const token=randomUUID();
const rollbackOnly=process.argv.includes('--rollback-only');
const extensionsOnly=process.argv.includes('--extensions-only');
const cacheOnly=process.argv.includes('--cache-only');
const offline=process.argv.includes('--offline');
assert.ok([offline,extensionsOnly,cacheOnly,rollbackOnly].filter(Boolean).length<=1);
if(!offline){
  const project=process.env.COMPOSE_PROJECT_NAME||'';
  assert.match(project,/^dnmp_audit[a-z0-9_]+$/);
  assert.equal(parseEnv(await readFile('.env','utf8')).COMPOSE_PROJECT_NAME,project,'请在独立测试目录初始化同名 .env');
  assert.equal(process.env.COMPOSE_FILE,undefined);
  const cli=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
  const model=JSON.parse(cli('compose','--profile','*','config','--format','json'));
  assert.equal(model.name,project);
  assert.ok(model.services.php.image.startsWith(`${project}-php:`));
  assert.equal(model.services.supervisor.image,model.services.php.image);
  const probe=model.services.php.volumes.find(v=>v.target==='/opt/dnmp-probe.php');
  assert.equal(probe?.type,'bind');
  assert.equal(resolve(probe.source),resolve('services/php/probe.php'));
  assert.equal(resolve(model.services.php.build.context),resolve('services/php'));
  const ids=cli('ps','-aq','--filter',`label=com.docker.compose.project=${project}`).split(/\s+/).filter(Boolean);
  for(const id of ids){
    const owner=cli('inspect','--format','{{index .Config.Labels "com.docker.compose.project.working_dir"}}',id);
    assert.equal(owner,process.cwd(),'测试项目已被其他目录占用');
  }
  if(!extensionsOnly)assert.ok(cli('compose','ps','-q','php'),'先启动测试项目 PHP');
}
const versions=JSON.parse(await readFile('panel/versions.json'));
const cwd=offline?await mkdtemp('.env.panel-test-'):process.cwd();
if(offline){
  await cp('panel',`${cwd}/panel`,{recursive:true});
  await cp('compose.yaml',`${cwd}/compose.yaml`);
}
const child=spawn(process.execPath,['panel/server.mjs'],{
  cwd,env:{...process.env,PANEL_TOKEN:token,PANEL_PORT:'19876'},stdio:['ignore','pipe','inherit']
});
async function api(body,expected=body?202:200) {
  const res=await fetch('http://127.0.0.1:19876/api/'+(body?'action':'status'),{
    headers:{Authorization:`Bearer ${token}`},method:body?'POST':'GET',body:JSON.stringify(body)
  });
  const data=await res.json();
  assert.equal(res.status,expected,data.error);
  return data;
}
async function run(action,name,value,expectedError,extensions) {
  const revision=action==='switch'||action.startsWith('container')?(await api()).revision:undefined;
  await api({action,name,value,extensions,revision});
  for(let i=0;i<600;i++){
    await delay(1000);
    const state=await api();
    if(!state.job.busy) {
      if(expectedError)assert.match(state.job.error,expectedError);
      else assert.ok(!state.job.error,state.job.error||state.job.detail);
      return state;
    }
  }
  throw Error('面板任务超时');
}
try {
  await new Promise((ok,fail)=>{child.stdout.once('data',ok);child.once('exit',()=>fail(Error('启动失败')))});
  assert.equal((await fetch('http://127.0.0.1:19876/api/status')).status,401);
  assert.equal((await fetch('http://127.0.0.1:19876/api/updates')).status,401);
  await api({action:'update',name:'redis',value:'99.0.0'},409);
  await api({action:'build',name:'mysql',value:''},400);
  await api({action:'containerStop',name:'php',value:'过期容器'},400);
  await api({action:'switch',name:'php',value:'latest'},400);
  await api({action:'switch',name:'php',value:versions.php[0],extensions:['unknown']},400);
  await api({action:'switch',name:'php',value:versions.php[0],extensions:['gd','gd']},400);
  await api({action:'start',name:'unknown'},400);
  await api({action:'switch',name:'php',value:versions.php[0],rebuild:'false'},400);
  if(offline) {
    assert.equal(Object.values((await api()).groups).flat().length,19);
    await api({action:'switch',name:'php',value:versions.php[0]},409);
    const base='http://127.0.0.1:19876/api/';
    const original=await (await fetch(base+'instance')).json();
    // 仅替换隔离副本：新进程预检就绪，但在接管端口之前退出。
    await writeFile(`${cwd}/panel/server.mjs`,"process.once('message',()=>process.exit(1));process.send('ready');");
    const restart=await fetch(base+'restart',{method:'POST',headers:{Authorization:`Bearer ${token}`}});
    assert.equal(restart.status,202);
    await restart.json();
    let recovered=false;
    for(let i=0;i<50&&!recovered;i++){
      await delay(100);
      const response=await fetch(base+'status',{headers:{Authorization:`Bearer ${token}`}}).catch(()=>null);
      recovered=response?.ok;
      await response?.text();
    }
    assert.ok(recovered,'端口交接失败后原面板应重新提供服务');
    assert.deepEqual(await (await fetch(base+'instance')).json(),original);
  } else if(cacheOnly){
    const before=await api(),initial=before.services.php.version;
    assert.ok(versions.php.slice(0,2).includes(initial));
    const source=await readFile('.env','utf8');
    const invalid=`${process.env.COMPOSE_PROJECT_NAME}-php:${initial}-none`;
    const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
    assert.equal(docker('image','ls','-q',invalid),'','测试标签已存在，请使用独立环境');
    docker('image','tag',before.services.php.image,invalid);
    try{
      const failed=await run('switch','php',initial,/多余扩展/,[]);
      assert.equal(failed.services.php.id,before.services.php.id);
      assert.equal(await readFile('.env','utf8'),source);
    }finally{docker('image','rm',invalid)}
    let stoppedWorker;
    for(const version of [versions.php.find(v=>v!==initial),initial]){
      const state=await run('switch','php',version);
      if(version!==initial)await api({action:'switch',name:'php',value:initial,revision:before.revision},409);
      assert.equal(state.services.php.version,version);
      if(state.services.supervisor?.state==='running'){
        assert.equal(execFileSync('docker',['compose','exec','-T','supervisor','php','-r','echo PHP_VERSION;'],{encoding:'utf8'}),version);
      }
      assert.match(state.job.detail,/已跳过编译/);
      console.log(`PHP ${version} 已复用`);
      if(version!==initial&&state.services.supervisor?.state==='running'){
        stoppedWorker=state.services.supervisor.id;
        await run('containerStop','supervisor',stoppedWorker);
      }
    }
    if(stoppedWorker){
      await checkStoppedWorker(stoppedWorker);
      assert.equal(docker('compose','exec','-T','supervisor','php','-r','echo PHP_VERSION;'),initial);
    }
  } else if(extensionsOnly){
    const version=versions.php[1];
    const state=await run('switch','php',version,undefined,['soap','bcmath']);
    assert.equal(state.services.php.version,version);
    assert.deepEqual(state.extensions.selected,['bcmath','soap']);
    for(const ext of ['bcmath','soap','redis'])assert.ok(state.extensions.installed.includes(ext));
    for(const ext of ['gd','imagick','memcached'])assert.ok(!state.extensions.installed.includes(ext));
    assert.match(await readFile('.env','utf8'),/^PHP_EXTENSIONS=bcmath-soap$/m);
  } else {
    assert.equal((await run('start','memcached')).services.memcached.state,'running');
    assert.equal((await run('restart','memcached')).services.memcached.state,'running');
    assert.equal((await run('stop','memcached')).services.memcached.state,'exited');
    await api({action:'logs',name:'nginx'},200);
    if(process.env.GITHUB_ACTIONS==='true'||rollbackOnly){
      const file='services/php/probe.php',probe=await readFile(file),env=await readFile('.env','utf8');
      const image=()=>execFileSync('docker',['compose','images','-q','nginx'],{encoding:'utf8'}).trim();
      const original=image();
      assert.ok(original);
      try{
        await writeFile(file,`<?php if ($_SERVER['SERVER_SOFTWARE'] === 'nginx/${versions.nginx[1]}') http_response_code(503); else echo 'DNMP OK';`);
        const state=await run('switch','nginx',versions.nginx[1],/FastCGI.*已恢复/);
        assert.equal(state.services.nginx.version,versions.nginx[0]);
        assert.equal(image(),original);
        assert.equal(await readFile('.env','utf8'),env);
        const phpId=state.services.php.id;
        await run('stop','nginx');
        const stopped=await run('switch','nginx',versions.nginx[1],/FastCGI.*已恢复/);
        assert.ok(['created','exited'].includes(stopped.services.nginx.state));
        assert.equal(stopped.services.php.id,phpId);
        assert.equal(await readFile('.env','utf8'),env);
      }finally{await writeFile(file,probe)}
      await run('start','nginx');
      const port=process.env.HTTP_PORT||8080;
      assert.equal((await (await fetch(`http://127.0.0.1:${port}/_dnmp_health`)).text()).trim(),'DNMP OK');
    }
    if(!rollbackOnly)await checkVersions();
  }
  console.log('面板检查通过');
} finally {
  if(child.exitCode===null&&child.signalCode===null){
    const exited=once(child,'exit');
    child.kill();
    await exited;
  }
  if(offline)await rm(cwd,{recursive:true});
}

async function checkStoppedWorker(id){
  assert.equal((await api()).services.supervisor.state,'exited');
  for(const action of ['containerStart','containerRestart','restart']){
    const result=await run(action,'supervisor',action==='restart'?undefined:id,/镜像不一致/);
    assert.equal(result.services.supervisor.id,id);
    assert.equal(result.services.supervisor.state,'exited');
  }
  await run('start','supervisor');
}

async function checkVersions(){
    const initial=await run('start','supervisor');
    const worker=initial.containers.find(c=>c.service==='supervisor');
    assert.equal(worker.id,initial.services.supervisor.id);
    assert.equal(initial.catalog.php.build,true);
    assert.equal(initial.catalog.redis.build,false);
    for(const action of ['containerStop','containerStart','containerRestart','containerStop']){
      const result=await run(action,'supervisor',worker.id);
      assert.equal(result.services.supervisor.id,worker.id);
      assert.equal(result.services.supervisor.state,action==='containerStop'?'exited':'running');
    }
    for(const [name,version] of [['nginx',versions.nginx[1]],['php',versions.php[1]]]){
      const state=await run('switch',name,version);
      assert.equal(state.selected[name],version);
      assert.equal(state.services[name].version,version);
      assert.ok((await readFile('.env','utf8')).includes(`${name.toUpperCase()}_VERSION=${version}`));
      assert.equal((await (await fetch(`http://127.0.0.1:${process.env.HTTP_PORT||8080}/`)).text()).trim(),'DNMP OK');
    }
    await checkStoppedWorker(worker.id);
    for(const service of ['php','supervisor']){
      assert.equal(execFileSync('docker',['compose','exec','-T',service,'php','-r','echo PHP_VERSION;'],{encoding:'utf8',env:{...process.env,PHP_VERSION:versions.php[1]}}),versions.php[1]);
    }
}
