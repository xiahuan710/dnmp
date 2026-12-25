import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';

const token=randomUUID();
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
async function run(action,name,value) {
  await api({action,name,value});
  for(let i=0;i<600;i++){
    await delay(1000);
    const state=await api();
    if(!state.job.busy) {
      assert.ok(!state.job.error,state.job.error||state.job.detail);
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
    for(const [name,version] of [['nginx','1.30.9'],['php','8.5.14']]){
      const state=await run('switch',name,version);
      assert.equal(state.selected[name],version);
      assert.ok((await readFile('.env','utf8')).includes(`${name.toUpperCase()}_VERSION=${version}`));
      assert.equal((await (await fetch('http://127.0.0.1:8080/')).text()).trim(),'DNMP OK');
    }
    assert.equal(execFileSync('docker',['compose','exec','-T','php','php','-r','echo PHP_VERSION;'],{encoding:'utf8'}),'8.5.14');
  }
  console.log('面板检查通过');
} finally {child.kill()}
