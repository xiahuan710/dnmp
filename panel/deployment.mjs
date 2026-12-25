import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {buildPHP} from './switch.mjs';
import {openSync,closeSync,writeFileSync,renameSync,unlinkSync,fchmodSync} from 'node:fs';

// 构建和校验期间不停止线上服务；只有即将发布时才进入需要回滚的阶段。
export async function prepareDeploymentPHP({plan,config,begin,rebuild,run,engine,validate}){
  const image=plan.model.services.php.image;
  const inspect=ref=>engine(['image','inspect','--format','{{.Id}}',ref]);
  const beforePublish=()=>{
    if(!isDeepStrictEqual(plan,config()))throw Error('准备 PHP 镜像期间部署配置已变化，请重新部署');
    return begin();
  };
  if(!rebuild&&await engine(['image','ls','--quiet',image])){
    const id=await inspect(image);
    await validate(image);
    if(await inspect(image)!==id)throw Error('校验期间 PHP 镜像已变化，请重新部署');
    await beforePublish();
    return id;
  }
  const task={};
  try{return (await buildPHP(task,run,engine,{},validate,image,beforePublish)).id}
  finally{if(task.detail)console.warn(task.detail)}
}

// flock 与父进程共享同一个打开的文件，父进程关闭描述符或退出时才释放锁。
export function acquireDeploymentLock(path='/run/dnmp-deploy.lock'){
  const fd=openSync(path,'a',0o600);
  let locked=false;
  try{
    const result=spawnSync('flock',['-n','3'],{stdio:['ignore','ignore','ignore',fd],timeout:5000});
    if(result.error||result.status!==0)return null;
    locked=true;
    return ()=>{if(locked){locked=false;closeSync(fd)}};
  }finally{if(!locked)closeSync(fd)}
}

export function saveFile(path,text,mode=0o600){
  const tmp=`${path}.${randomUUID()}`;
  const fd=openSync(tmp,'wx',0o600);
  try{
    try{
      writeFileSync(fd,text);
      if(mode!==0o600)fchmodSync(fd,mode);
    }finally{closeSync(fd)}
    renameSync(tmp,path);
  }catch(error){
    try{unlinkSync(tmp)}catch(e){if(e.code!=='ENOENT')console.warn(`临时文件清理失败：${tmp}`)}
    throw error;
  }
}

export function commitBaseline(dir,text,id,read,save=saveFile){
  const index=`${dir}/latest`;
  const previous=id?read(index):null;
  if(id)save(index,id);
  try{save(`${dir}/current.json`,text)}
  catch(error){
    if(id){
      try{
        if(previous===null)unlinkSync(index);
        else save(index,previous);
      }catch(e){throw Error(`${error.message}；恢复原备份索引失败：${e.message}`)}
    }
    throw error;
  }
}

export function withBackupTags(docker,create){
  const created=[];
  const inspect=ref=>docker('image','inspect','--format','{{.Id}}',ref);
  try{
    return create((source,image,tag)=>{
      let ref;
      try{ref=inspect(source)}catch{}
      docker('image','tag',ref===image?source:image,tag);
      created.push({tag,expected:image});
      const actual=inspect(tag);
      if(actual!==image)throw Error(`${tag} 镜像标签已变化，停止部署`);
    });
  }catch(error){
    for(const {tag,expected} of created){
      try{
        if(inspect(tag)!==expected)throw Error('标签已变化');
        docker('image','rm','--no-prune',tag);
      }catch(e){console.warn(`保留未清理的备份标签 ${tag}：${e.message}`)}
    }
    throw error;
  }
}
