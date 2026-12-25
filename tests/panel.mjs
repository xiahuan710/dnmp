import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {readFile,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';

const token=randomUUID();
const versions=JSON.parse(await readFile('panel/versions.json'));
const child=spawn(process.execPath,['panel/server.mjs'],{
  env:{...process.env,PANEL_TOKEN:token,PANEL_PORT:'19876'},stdio:['ignore','pipe','inherit']
});
async function api(body,expected=body?202:200) {
  const res=await fetch('http://127.0.0.1:19876/api/'+(body?'action':'status'),{
    headers:{Authorization:`Bearer ${token}`},method:body?'POST':'GET',body:JSON.stringify(body)
  });
  const data=await res.json();
  assert.equal(res.status,expected,data.error);
  return data;
}
async function run(action,name,value,expectedError) {
  await api({action,name,value});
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
  await api({action:'switch',name:'php',value:'latest'},400);
  await api({action:'start',name:'unknown'},400);
  if(process.argv.includes('--offline')) {
    assert.equal(Object.values((await api()).groups).flat().length,19);
  } else {
    assert.equal((await run('start','memcached')).services.memcached.state,'running');
    assert.equal((await run('restart','memcached')).services.memcached.state,'running');
    assert.equal((await run('stop','memcached')).services.memcached.state,'exited');
    await api({action:'logs',name:'nginx'},200);
    if(process.env.GITHUB_ACTIONS==='true'){
      const file='services/php/probe.php',probe=await readFile(file),env=await readFile('.env','utf8');
      const image=()=>execFileSync('docker',['compose','images','-q','nginx'],{encoding:'utf8'}).trim();
      const original=image();
      assert.ok(original);
      try{
        await writeFile(file,'<?php http_response_code(503);');
        const state=await run('switch','nginx',versions.nginx[1],/FastCGI.*已恢复/);
        assert.equal(state.services.nginx.version,versions.nginx[0]);
        assert.equal(image(),original);
        assert.equal(await readFile('.env','utf8'),env);
      }finally{await writeFile(file,probe)}
    }
    await run('start','supervisor');
    await run('stop','supervisor');
    for(const [name,version] of [['nginx',versions.nginx[1]],['php',versions.php[1]]]){
      const state=await run('switch',name,version);
      assert.equal(state.selected[name],version);
      assert.equal(state.services[name].version,version);
      assert.ok((await readFile('.env','utf8')).includes(`${name.toUpperCase()}_VERSION=${version}`));
      assert.equal((await (await fetch('http://127.0.0.1:8080/')).text()).trim(),'DNMP OK');
    }
    assert.equal((await api()).services.supervisor.state,'exited');
    await run('start','supervisor');
    for(const service of ['php','supervisor']){
      assert.equal(execFileSync('docker',['compose','exec','-T',service,'php','-r','echo PHP_VERSION;'],{encoding:'utf8',env:{...process.env,PHP_VERSION:versions.php[1]}}),versions.php[1]);
    }
  }
  console.log('面板检查通过');
} finally {child.kill()}
