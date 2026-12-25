import {checkMysql,updateSetting} from './switch.mjs';
import {parseEnv} from 'node:util';

const sources={
  nginx:'nginx',mysql:'mysql',mariadb:'mariadb',redis:'redis',memcached:'memcached',
  phpmyadmin:'phpmyadmin','phpmyadmin-web':'nginx',phpredisadmin:'erikdubbelboer/phpredisadmin',
  openresty:'openresty/openresty',rabbitmq:'rabbitmq',mongodb:'mongo','mongo-express':'mongo-express',
  node:'node',elasticsearch:'elasticsearch',kibana:'kibana',logstash:'logstash'
};
const cache=new Map();
async function tags(repo){
  const hub=repo.includes('/');
  const url=hub?`https://hub.docker.com/v2/namespaces/${repo.replace('/','/repositories/')}/tags?page_size=100`:
    `https://raw.githubusercontent.com/docker-library/official-images/master/library/${repo}`;
  const response=await fetch(url,{signal:AbortSignal.timeout(10000),redirect:'error'});
  if(!response.ok)throw Error(`HTTP ${response.status}`);
  if(hub)return (await response.json()).results.map(t=>t.name);
  return [...(await response.text()).matchAll(/^Tags: (.+)$/gm)].flatMap(m=>m[1].split(/,\s*/));
}
function cachedTags(repo){
  let entry=cache.get(repo);
  if(!entry||entry.until<Date.now()){
    entry={until:Date.now()+600000,result:tags(repo)};
    entry.result.catch(()=>cache.delete(repo));
    cache.set(repo,entry);
  }
  return entry.result;
}
export function compare(a,b){
  const left=a.split('.').map(Number),right=b.split('.').map(Number);
  for(let i=0;i<Math.max(left.length,right.length);i++){
    const diff=(left[i]||0)-(right[i]||0);
    if(diff)return diff;
  }
  return 0;
}
export function latest(tags,current,suffix){
  const prefix=current.split('.').slice(0,2).join('.')+'.';
  return tags.filter(t=>t.endsWith(suffix)).map(t=>t.slice(0,t.length-suffix.length))
    .filter(v=>v.startsWith(prefix)&&/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(v))
    .sort((a,b)=>compare(b,a))[0];
}
export async function checkUpdates(model,selected,lookup=cachedTags,phpSuffix='-fpm-alpine3.25'){
  const results={supervisor:{message:'随 PHP 更新'},tengine:{message:'源码构建，需手动核对源码摘要'}};
  await Promise.all(Object.entries({...sources,php:'php'}).map(async ([name,repo])=>{
    const service=model.services[name];
    if(!service)return;
    const php=name==='php';
    const match=service.image?.match(/^([^:]+):(\d+\.\d+\.\d+(?:\.\d+)?)(-.*)?$/);
    if(!php&&match?.[1]!==repo){results[name]={message:'自定义镜像或非固定版本'};return}
    const current=php?selected.php:match[2];
    const suffix=php?phpSuffix:match[3]||'';
    const row=results[name]={current};
    if((php&&service.build?.args?.PHP_VERSION!==current)||(name==='nginx'&&selected.nginx!==current)){
      row.message='镜像与版本配置不一致';return;
    }
    if(php&&/^(5|7)\.|^8\.[01]\./.test(current)){row.message='已停止支持，可在上方切换分支';return}
    try{
      const version=latest(await lookup(repo),current,suffix);
      if(!version)row.message='未找到同分支匹配标签';
      else if(compare(version,current)<0)row.message='配置版本高于清单版本';
      else if(compare(version,current)===0)row.message='本分支已最新';
      else {
        row.value=version;
        row.image=`${repo}:${version}${suffix}`;
        row.previous=service.image;
      }
    }catch{row.message='检测失败，请稍后重试'}
  }));
  return results;
}

const versionKey=name=>(name==='node'?'DNMP_NODE':name.toUpperCase().replaceAll('-','_'))+'_VERSION';
export function snapshotVersions(text,current,services,installed){
  const saved=parseEnv(text),live=parseEnv(current);
  for(const name of ['php',...Object.keys(sources)]){
    const key=versionKey(name);
    if(!services[name]?.image||!live[key])continue;
    const keys=name==='php'?[key,'PHP_EXTENSIONS','DNMP_PHP_STAGE']:[key];
    const changed=keys.filter(k=>(saved[k]||'')!==(live[k]||''));
    if(!changed.length||!installed(name,services[name].image))continue;
    for(const k of changed)text=updateSetting(text,k,live[k]||'');
  }
  return text;
}

export async function updateService({name,offer,job,compose,inspect,text,save,engine,environment={}}){
  const key=versionKey(name);
  if(Object.hasOwn(environment,key))throw Error(`${key} 由面板进程环境指定，请移除覆盖后再更新`);
  const env={[key]:offer.value};
  const config=async vars=>JSON.parse(await compose(['config','--format','json'],vars));
  const old=await config({}),next=await config(env);
  if(old.services[name].image!==offer.previous||next.services[name].image!==offer.image)
    throw Error('镜像配置已变化或不支持此更新，请检查 Compose 配置');
  if(name==='mysql')checkMysql(next);
  const before=(await inspect())[name];
  if(before&&(!['running','created','exited'].includes(before.state)||before.image!==offer.previous))
    throw Error('容器状态或镜像与配置不一致，请先核对');
  const running=before?.state==='running';
  const imageId=ref=>engine(['image','inspect','--format','{{.Id}}',ref]);
  const containerImage=id=>engine(['container','inspect','--format','{{.Image}}',id]);
  const original=before&&await containerImage(before.id);
  if(before&&original!==await imageId(offer.previous))throw Error('旧镜像标签已变化，无法保证恢复，请先核对');
  const run=(args,vars)=>compose(args,vars,true);
  const up=['up',...(running?['-d','--wait','--wait-timeout','180']:['--no-start']),
    '--no-deps','--force-recreate','--no-build','--pull','never',name];
  job.stage='拉取新镜像';
  await run(['pull',name],env);
  if(job.cancelled)throw Error('操作已取消');
  // 读取目标镜像仍是预检；失败时原容器未动，不应触发强制重建。
  const expectedImage=await imageId(offer.image);
  if(before&&await imageId(offer.previous)!==original)
    throw Error('拉取期间旧镜像标签已变化，已停止更新');
  if(job.cancelled)throw Error('操作已取消');
  const current=(await inspect())[name];
  if(current?.id!==before?.id||current?.state!==before?.state)
    throw Error('拉取期间容器已变化，请刷新后重试');
  if(job.cancelled)throw Error('操作已取消');
  async function replace(vars,image,expected){
    await run(up,vars);
    const after=(await inspect())[name];
    if(after?.image!==image||(running?after.state!=='running':!['created','exited'].includes(after.state))||
       await containerImage(after.id)!==expected)
      throw Error('容器镜像或启停状态不符');
  }
  try{
    job.stage='应用并验证更新';
    if(before)await replace(env,offer.image,expectedImage);
    if(await imageId(offer.image)!==expectedImage)throw Error('保存前目标镜像标签已变化，请重新检测');
    if(!before&&(await inspect())[name])throw Error('保存前容器已创建，请刷新后重试');
    if(job.cancelled)throw Error('操作已取消');
    job.committing=true;
    await save(text,updateSetting(text,key,offer.value));
  }catch(e){
    if(!before)throw e;
    job.recovering=true;
    try{
      if(await imageId(offer.previous)!==original)
        throw Error('旧标签已变化，未启动未经确认的镜像');
      await replace({[key]:offer.current},offer.previous,original);
    }
    catch(err){throw Error(`${e.message}；恢复旧镜像失败：${err.message}`)}
    throw Error(`${e.message}；已恢复旧镜像`);
  }
}
