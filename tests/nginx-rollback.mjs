// 使用本地两个 Nginx 镜像模拟拉取，容器重建、HTTP 请求、标签变化和回滚均使用真实 Docker。
import {switchVersion} from '../panel/switch.mjs';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';

const {nginx:[old,value],php:[php]}=JSON.parse(await readFile('panel/versions.json'));
const project='dnmp_audit_'+randomUUID(),source=project+':old',target=project+':new';
const docker=(args,input)=>execFileSync('docker',args,{encoding:'utf8',input,timeout:150000}).trim();
const tags=new Set([source,target]);
const engine=async args=>{
  if(args[1]==='tag')tags.add(args[3]);
  return docker(args);
};
const run=async(args,env={})=>{
  if(args[0]==='pull')return docker(['tag',`nginx:${value}-alpine`,target]);
  const image=env.DNMP_NGINX_IMAGE||(env.NGINX_VERSION===value?target:source);
  const services={php:{image:`dnmp_local-php:${php}`},nginx:{image,ports:['127.0.0.1::80']}};
  return docker(['compose','-p',project,'-f','-',...args],JSON.stringify({services}));
};
const inspect=async()=>{
  const raw=await run(['ps','-a','--format','json']);
  const rows=raw.startsWith('[')?JSON.parse(raw):raw.split('\n').map(s=>JSON.parse(s));
  return Object.fromEntries(rows.map(r=>[r.Service,{id:r.ID,state:r.State,image:r.Image,
    port:r.Publishers?.find(p=>p.TargetPort===80)?.PublishedPort}]));
};
const actual=async()=>await run(['exec','-T','nginx','printenv','NGINX_VERSION']);
let checks=0;
try{
  docker(['tag',`nginx:${old}-alpine`,source]);
  await run(['up','-d','--wait','--pull','never']);
  assert.equal(await actual(),old);
  await assert.rejects(switchVersion({
    name:'nginx',key:'NGINX_VERSION',old,value,job:{},engine,inspect,actual,run,
    check:async port=>{
      const response=await fetch(`http://127.0.0.1:${port}`,{signal:AbortSignal.timeout(5000)});
      await response.text();
      assert.equal(response.status,200);
      if(++checks===1){
        docker(['tag',target,source]);
        throw Error('模拟检查失败');
      }
    },commit:assert.fail
  }),/模拟检查失败.*已恢复/);
  assert.equal(checks,2);
  assert.equal(await actual(),old);
  assert.equal(docker(['image','inspect','--format','{{.Id}}',source]),
    docker(['image','inspect','--format','{{.Id}}',target]));
  console.log(`Nginx ${value} 回滚到 ${old}，HTTP 200，外部更新已保留`);
}finally{
  await run(['down']);
  for(const tag of tags)if(docker(['image','ls','-q',tag]))docker(['image','rm',tag]);
}
