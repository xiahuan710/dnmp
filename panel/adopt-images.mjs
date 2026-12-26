import {readFile,writeFile,rename,unlink,mkdir,statfs,stat,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWriteStream} from 'node:fs';
import {createGzip} from 'node:zlib';
import {pipeline} from 'node:stream/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {phpQuery,required} from './php.mjs';

const origin='/etc/dnmp/origin';
const ensure=(ok,msg)=>{if(!ok)throw Error(msg)};
export const adoptedDefaults=['gd','exif','zip','intl','imagick','memcached'];
export async function phpRecipe(source){
  const load=file=>readFile(new URL('../services/php/'+file,import.meta.url),'utf8');
  const template=await load('Dockerfile');
  const start=template.indexOf('COPY extensions.sha256 '),end=template.indexOf('COPY --from=composer ',start);
  const command=source.match(/^RUN chmod \+x \/usr\/local\/bin\/install-php-extensions[^\n]*(?:\n[ \t]+[^\n]*)*/m);
  ensure(start>=0&&end>start&&command?.[0].includes('PHP85_EXTENSIONS'),'无法识别接管环境的 PHP 扩展构建步骤');
  const install=`ARG PHP_EXTENSIONS
RUN apk add --no-cache git && IPE_PROCESSOR_COUNT=2 install-php-extensions pdo_mysql mysqli mbstring curl $(echo "$PHP_EXTENSIONS" | tr '-' '\\n' | grep -Ex 'gd|exif|zip|intl|bcmath|pcntl|sockets|soap|xsl')
${template.slice(start,end)}`;
  return {source:source.replace(command[0],()=>install),checksums:await load('extensions.sha256')};
}
export async function backupMysql(id,job){
  const dir='/var/lib/dnmp/mysql-backups';
  await mkdir(dir,{recursive:true,mode:0o700});
  const {bsize,bavail}=await statfs(dir);
  ensure(bsize*bavail>4*1024**3,'备份空间不足 4 GiB');
  const file=`${dir}/${Date.now()}.sql.gz`;
  const child=spawn('docker',['exec',id,'sh','-ec',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysqldump --all-databases --single-transaction --quick --routines --events --triggers --hex-blob --set-gtid-purged=OFF'],
    {stdio:['ignore','pipe','ignore'],timeout:1800000});
  job.stage='正在备份 MySQL 全库';
  job.stop=()=>child.kill();
  try{
    const [[code]]=await Promise.all([once(child,'close'),pipeline(child.stdout,createGzip(),createWriteStream(file+'.part',{flags:'wx',mode:0o600}))]);
    ensure(!job.cancelled&&code===0&&(await stat(file+'.part')).size>100,'数据库导出未完成');
    await rename(file+'.part',file);
    job.notice='已保存：'+file;
  }finally{
    delete job.stop;
    if(child.exitCode===null)child.kill();
    await unlink(file+'.part').catch(()=>{});
  }
}
export function adoptedImages(spec,docker,inspect,actual){
  const stateFile=`${origin}/active.json`;
  const state=()=>readFile(stateFile,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return {};throw e});
  const cli=['compose','--project-directory',spec.nginx.dir,'--env-file',origin+'/.env','-p',spec.nginx.project,
    '-f',origin+'/docker-compose.yml','-f',origin+'/docker-compose.migration.json'];
  const model=async()=>JSON.parse(await docker([...cli,'config','--format','json']));
  async function change(name,version,extensions,job,onlyBuild=false){
    const php=name==='php',s=spec[name],before=(await inspect())[name];
    ensure(['php','nginx'].includes(name)&&/^\d+\.\d+\.\d+$/.test(version),'版本无效');
    ensure(before.state==='running','请先启动目标服务');
    const saved=await state(),previous=await actual(name);
    const selected=php?[...new Set(extensions||saved.php?.extensions||adoptedDefaults)].sort():[];
    const args={...(await model()).services[s.service].build.args};
    const recipe=origin+'/'+name+'.Dockerfile';
    const source=await readFile(recipe);
    const modern=v=>php&&Number(v.split('.')[0])===8&&Number(v.split('.')[1])>=6;
    const custom=modern(version)||modern(previous)?await phpRecipe(source.toString().replaceAll('\r\n','\n')):null;
    function image(v,ext){
      const build={...args};
      if(php){
        build.PHP85_VERSION=`php:${v}-fpm-alpine`;
        build.PHP85_EXTENSIONS=['pdo_mysql','mysqli','mbstring','curl','opcache','redis',...ext].join(',');
        if(modern(v))build.PHP_EXTENSIONS=ext.join('-');
      }else build.NGINX_VERSION=v+'-alpine';
      const key=createHash('sha256').update(modern(v)?custom.source+custom.checksums:source).update(JSON.stringify(build)).digest('hex').slice(0,16);
      return {tag:`dnmp-managed-${name}:${v}-${key}`,build};
    }
    const {tag,build}=image(version,selected);
    const oldExtensions=php?[...(saved.php?.extensions||adoptedDefaults)].sort():[];
    const oldTag=image(previous,oldExtensions).tag;
    const original=await docker(['inspect','--format','{{.Image}}',before.id]);
    const rollback=`dnmp-restore-${name}:${original.slice(7,23)}`;
    await docker(['tag',original,rollback]);
    const same=tag===oldTag;
    if(!await docker(['image','ls','-q',oldTag]))await docker(['tag',original,oldTag]);
    const cached=await docker(['image','ls','-q',tag]);
    if(job.rebuild||!cached){
      job.stage='按原环境构建候选镜像';
      const dir=modern(version)?await mkdtemp(join(tmpdir(),'dnmp-php-')):null;
      try{
        if(dir){
          await writeFile(join(dir,'Dockerfile'),custom.source);
          await writeFile(join(dir,'extensions.sha256'),custom.checksums);
        }
        await docker(['build',...(job.rebuild?['--no-cache']:[]),'-f',dir?join(dir,'Dockerfile'):recipe,'-t',tag,
          ...Object.entries(build).flatMap(([k,v])=>['--build-arg',`${k}=${v}`]),dir||origin+'/empty'],{},true);
      }finally{if(dir)await rm(dir,{recursive:true,force:true})}
    }
    job.stage='验证候选镜像';
    if(php){
      const [v,mods]=JSON.parse(await docker(['run','--rm','--network','none',tag,'php','-r',phpQuery]));
      ensure(v===version&&[...required,...selected].every(x=>mods.includes(x)),'候选 PHP 版本或扩展不匹配');
      await docker(['run','--rm','--network','none','--volumes-from',before.id+':ro','--tmpfs','/var/log/php:mode=1777',tag,'php-fpm','-t']);
    }else{
      const result=await docker(['run','--rm','--network','none',tag,'nginx','-v']);
      ensure(result.includes('nginx/'+version),'候选 Nginx 版本不匹配');
      await docker(['run','--rm','--network','container:'+before.id,'--volumes-from',before.id+':ro','--tmpfs','/var/log/nginx',tag,'nginx','-t']);
    }
    if(onlyBuild){job.notice=`已验证镜像 ${tag}`;return}
    ensure(!job.cancelled&&(await inspect())[name]?.id===before.id,'已取消或目标容器已变化');
    if(same&&!job.rebuild){job.notice='已在使用此镜像';return}
    job.committing=true;
    const override=origin+'/'+name+'.override.json';
    async function publish(image,v){
      const tmp=override+'.'+randomUUID();
      await writeFile(tmp,JSON.stringify({services:{[s.service]:{image,pull_policy:'never'}}}),{mode:0o600});
      await rename(tmp,override);
      await docker([...cli,'-f',override,'up','-d','--no-deps','--no-build','--force-recreate','--wait',s.service],{},true);
      ensure(await actual(name)===v,'容器版本校验失败');
      const item=(await inspect())[name];
      await docker(['exec',item.id,php?'php-fpm':'nginx','-t']);
    }
    try{
      job.stage='切换并验证线上容器';
      await publish(tag,version);
      saved[name]={image:tag,version,extensions:selected,rollback,previous};
      await writeFile(stateFile+'.tmp',JSON.stringify(saved),{mode:0o600});
      await rename(stateFile+'.tmp',stateFile);
    }catch(e){
      job.recovering=true;
      await publish(rollback,previous);
      throw Error('已恢复原镜像：'+e.message);
    }
  }
  return {state,change,model};
}
