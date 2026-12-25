import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

export function coreServices(host){
  return [...(['mysql','mariadb'].includes(host)?[host]:[]),'redis','php','nginx'];
}

export function checkMysql(model){
  const mysql=model.services.mysql;
  const series=mysql.image.match(/(?:^|\/)mysql:(\d+\.\d+)(?:\.|$)/)?.[1];
  const volume={'26.10':'mysql26','9.7':'mysql97','8.4':'mysql84','8.0':'mysql80','5.7':'mysql57'}[series];
  const mount=mysql.volumes.find(v=>v.target==='/var/lib/mysql');
  if(!volume||mount?.type!=='volume'||mount.source!==volume||
     model.volumes?.[volume]?.name!==`${model.name}_${volume}`)
    throw Error(`${mysql.image} 与数据卷不匹配，请核对 MYSQL_VERSION 和 MYSQL_VOLUME${volume?'，应使用 '+volume:''}`);
}

// 同一标签只能指向一个镜像；优先留给 PHP，其余不同镜像使用独立备份标签。
export function restoreRefs(images){
  const primary=new Map();
  if(images.php)primary.set(images.php.source,images.php.image);
  return Object.fromEntries(Object.entries(images).map(([name,{source,image,tag}])=>{
    if(!primary.has(source))primary.set(source,image);
    return [name,primary.get(source)===image?source:tag];
  }));
}

export function updateSetting(text,key,value){
  const pattern=new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=.*$`,'gm');
  const line=`${key}=${value}`;
  if(pattern.test(text))return text.replace(pattern,line);
  if(!value)return text;
  const eol=text.includes('\r\n')?'\r\n':'\n';
  return text+(text.endsWith('\n')?'':eol)+line+eol;
}

export async function probe(port){
  if(!port)throw Error('未找到 HTTP 映射端口');
  for(let i=0;i<10;i++){
    try{
      const response=await fetch(`http://127.0.0.1:${port}/_dnmp_health`,{
        redirect:'error',signal:AbortSignal.timeout(2000)
      });
      if(response.status===200&&(await response.text()).trim()==='DNMP OK')return;
    }catch{}
    await delay(500);
  }
  throw Error(`端口 ${port} 的 HTTP / FastCGI 检查失败`);
}

export async function buildPHP(job,run,engine,env,validate,image,beforePublish){
  const tag=`dnmp-build:${randomUUID()}`;
  const vars={...env,DNMP_PHP_IMAGE:tag};
  if(await run(['config','--images','php'],vars)!==tag)
    throw Error('当前 Compose 配置不支持临时 PHP 镜像，请先升级 compose.yaml');
  try{
    await run(['build',...(job.rebuild?['--no-cache']:[]),'php'],vars);
    const inspect=()=>engine(['image','inspect','--format','{{.Id}}',tag]);
    const id=await inspect();
    await validate?.(tag);
    if(await inspect()!==id)throw Error('校验期间临时 PHP 镜像已变化');
    await beforePublish?.();
    if(job.cancelled)throw Error('操作已取消');
    if(await inspect()!==id)throw Error('发布前临时 PHP 镜像已变化');
    await engine(['image','tag',tag,image]);
    return {image,id};
  }finally{
    const recovering=job.recovering;
    job.recovering=true;
    try{await engine(['image','rm',tag])}
    catch(e){if(!/no such image/i.test(e.message))job.detail=(job.detail||'')+`\n临时镜像清理失败：${tag}`}
    finally{job.recovering=recovering}
  }
}

export async function preparePHP(job,run,engine,env={},validate,beforePublish){
  job.stage='检查本地 PHP 镜像';
  const image=await run(['config','--images','php'],env);
  if(!image||/\s/.test(image))throw Error('无法确定 PHP 镜像');
  if(!job.rebuild&&await engine(['image','ls','--quiet',image])){
    const inspect=()=>engine(['image','inspect','--format','{{.Id}}',image]);
    const id=await inspect();
    await validate?.(image);
    if(await inspect()!==id)throw Error('校验期间 PHP 缓存镜像已变化，请重试');
    job.detail=(job.detail||'')+`\n复用本地 PHP 镜像 ${image}，已跳过编译\n`;
    return {image,id,cached:true};
  }
  job.stage='编译 PHP 和扩展';
  return buildPHP(job,run,engine,env,validate,image,beforePublish);
}

export async function checkWorkerImage(engine,phpId,workerId){
  const [php,worker]=await Promise.all([phpId,workerId].map(id=>
    engine(['container','inspect','--format','{{.Image}}',id])));
  if(!php||php!==worker)throw Error('Supervisor 与 PHP 镜像不一致，请在组件管理中启动 Supervisor 以同步镜像');
}

export async function switchVersion({name,value,old,key,job,inspect,actual,run,engine,commit,buildEnv={},check=probe,validate}){
  const before=structuredClone(await inspect());
  const running=n=>before[n]?.state==='running';
  const php=name==='php';
  if(!php&&!running('php'))throw Error('请先启动 PHP，再切换 Nginx');
  const targets=php&&running('supervisor')?[name,'supervisor']:[name];
  const web=['nginx','openresty','tengine'];
  const watched=php?['php','supervisor',...web]:['nginx','php'];
  for(const n of watched){
    if(before[n]&&!['running','exited','created'].includes(before[n].state))
      throw Error(`${n} 状态为 ${before[n].state}，请先恢复或停止该容器`);
  }
  const proxies=php?web.filter(running):[];
  const active=targets.filter(running);
  const env={[key]:value,...buildEnv}, restore={[key]:old}, tags=[], backups=[];
  const imageId=ref=>engine(['image','inspect','--format','{{.Id}}',ref]);
  const originals=new Map();
  const retain=async(ref,id)=>{
    const tag=`dnmp-rollback:${randomUUID()}`;
    await engine(['image','tag',ref,tag]);
    tags.push(tag);
    if(await imageId(tag)!==id)throw Error(`${ref} 回滚镜像与原镜像不一致`);
    return tag;
  };
  const up=['up','-d','--wait','--wait-timeout','120','--force-recreate','--no-build','--pull','never','--no-deps'];
  const skipped=new Set();
  const reload=async (vars,recovering=false)=>{
    if(!proxies.length)return [];
    const current=await inspect();
    const stable=proxies.filter(n=>{
      if(!skipped.has(n)&&current[n]?.state==='running'&&current[n].id===before[n].id)return true;
      skipped.add(n);
      return false;
    });
    if(skipped.size&&!recovering)throw Error(`重建期间代理容器已变化：${[...skipped].join(', ')}`);
    if(stable.length)await run(['restart',...stable],vars);
    return stable;
  };
  let changed=false,published;
  const checkState=async()=>{
    if(job.cancelled)throw Error('操作已取消');
    const current=await inspect();
    for(const n of watched){
      if(before[n]?.id!==current[n]?.id||before[n]?.state!==current[n]?.state){
        throw Error(`${n} 容器或状态已变化，请刷新后重试`);
      }
    }
    if(job.cancelled)throw Error('操作已取消');
  };
  try{
    job.stage='保留原镜像';
    await run(['config','-q'],env);
    for(const n of targets){
      if(!before[n])continue;
      // Compose 标签可能记录平台清单摘要；与 image inspect .Id 对比要用容器 .Image。
      const expected=await engine(['container','inspect','--format','{{.Image}}',before[n].id]);
      const source=before[n].image;
      if(!source)throw Error(`${n} 容器没有可用的镜像引用`);
      // 多平台镜像的容器摘要不一定能直接用于 docker image tag。
      const current=await imageId(source).catch(()=>null);
      const tag=await retain(current===expected?source:expected,expected);
      // 正式标签可能已更新，但运行中的容器仍在用旧构建。
      if(current&&!originals.has(source)){
        originals.set(source,{id:current,tag:current===expected?tag:await retain(source,current)});
      }
      const imageKey=`DNMP_${n.toUpperCase()}_IMAGE`;
      restore[imageKey]=tag;
      backups.push({name:n,source,expected,imageKey});
    }
    if(php)published=await preparePHP(job,run,engine,env,validate,checkState);
    else {
      job.stage='拉取 Nginx 镜像';
      const image=await run(['config','--images',name],env);
      if(!image||/\s/.test(image))throw Error('无法确定 Nginx 镜像');
      await run(['pull',name],env);
      published={image,id:await imageId(image)};
    }
    await checkState();
    job.stage='重建并检查服务';
    changed=true;
    await run([...up,...targets],env);
    await run(['exec','-T',name,php?'php-fpm':'nginx','-t'],env);
    for(const n of targets)if(await actual(n)!==value)throw Error(`${n} 运行版本不符`);
    {
      const rebuilt=await inspect();
      if(await engine(['container','inspect','--format','{{.Image}}',rebuilt[name].id])!==published.id)
        throw Error(`${name} 实际镜像与本次校验结果不一致`);
      if(targets.includes('supervisor'))await checkWorkerImage(engine,rebuilt.php.id,rebuilt.supervisor.id);
    }
    await reload(env);
    const after=await inspect();
    await Promise.all((php?proxies:['nginx']).map(n=>check(after[n]?.port)));
    if(job.cancelled)throw Error('操作已取消');
    job.committing=true;
    await commit();
  }catch(err){
    job.recovering=true;
    // 缓存校验或预检失败时，原标签可能已指向其他构建，不能用运行中的旧镜像覆盖它。
    if(!changed&&(!published||published.cached))throw err;
    job.stage='恢复原镜像';
    try{
      for(const [source,original] of originals){
        if(published.cached||source!==published.image)continue;
        const live=await imageId(source).catch(()=>null);
        if(live!==published.id)continue;
        if(live!==original.id){
          await engine(['image','tag',original.tag,source]);
          if(await imageId(source)!==original.id)throw Error(`${source} 标签恢复失败`);
        }
      }
      for(const {source,expected,imageKey} of backups){
        if(await imageId(source).catch(()=>null)===expected)restore[imageKey]=source;
      }
    }catch(recovery){
      throw Error(`${err.message}；恢复失败：${recovery.message}；保留镜像 ${tags.splice(0).join(', ')}`);
    }
    if(!changed)throw err;
    try{
      if(active.length)await run([...up,...active],restore);
      if(!running(name)){
        if(before[name])await run(['up','--no-start','--no-deps','--force-recreate','--no-build','--pull','never',name],restore);
        else await run(['rm','-s','-f',name],restore);
      }
      const reloaded=await reload(restore,true);
      const restored=await inspect();
      if(!before[name]&&restored[name])throw Error(`${name} 新建容器未清除`);
      for(const {name:n,expected} of backups){
        const container=restored[n];
        const valid=running(n)?container?.state==='running':['created','exited'].includes(container?.state);
        if(!valid||await engine(['container','inspect','--format','{{.Image}}',container.id])!==expected)
          throw Error(`${n} 原容器状态或镜像未恢复`);
      }
      if(running('php'))await Promise.all((php?reloaded:active).map(n=>check(restored[n]?.port)));
      for(const {name:n,source,imageKey} of backups){
        const ref=restore[imageKey];
        if(ref===source)continue;
        tags.splice(tags.indexOf(ref),1);
        job.detail=(job.detail||'')+`\n${n} 使用独立恢复镜像 ${ref}`;
      }
    }catch(recovery){
      throw Error(`${err.message}；恢复失败：${recovery.message}；保留镜像 ${tags.splice(0).join(', ')}`);
    }
    if(skipped.size)throw Error(`${err.message}；已恢复 PHP，未重启状态变化的代理：${[...skipped].join(', ')}`);
    throw Error(`${err.message}；已恢复切换前状态`);
  }finally{
    job.recovering=true;
    for(const tag of tags)await engine(['image','rm',tag]).catch(()=>{job.detail+=`\n保留临时镜像 ${tag}`});
    job.recovering=false;
  }
}
