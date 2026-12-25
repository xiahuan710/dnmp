import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,existsSync,readdirSync,rmSync,statSync} from 'node:fs';
import {acquireDeploymentLock,commitBaseline,saveFile,withBackupTags,prepareDeploymentPHP} from '../panel/deployment.mjs';
import {spawnSync} from 'node:child_process';

const read=p=>existsSync(p)?readFileSync(p,'utf8'):null;
for(const mode of ['build-error','invalid','config-change','cache-change','build-change','cache','build']){
  test(`部署准备阶段：${mode}`,async()=>{
    const image='demo:php',plan={model:{services:{php:{image}}}};
    const images=new Map([[image,'old']]),events=[];
    const task=prepareDeploymentPHP({
      plan,rebuild:!mode.startsWith('cache'),
      config:()=>mode==='config-change'?{}:structuredClone(plan),
      begin:()=>events.push('begin'),
      run:(args,vars)=>{
        if(args[0]==='config')return vars.DNMP_PHP_IMAGE;
        if(mode==='build-error')throw Error('构建失败');
        images.set(vars.DNMP_PHP_IMAGE,'new');
      },
      engine:args=>{
        if(args[1]==='rm')return images.delete(args[2]);
        if(args[1]==='tag'){events.push('publish');images.set(args[3],images.get(args[2]));return}
        return images.get(args.at(-1));
      },
      validate:ref=>{
        events.push('validate');
        assert.equal(images.get(ref),mode.startsWith('cache')?'old':'new');
        if(mode==='invalid')throw Error('扩展不符');
        if(mode==='cache-change')images.set(image,'external');
        if(mode==='build-change')images.set(ref,'external');
      }
    });
    if(mode==='build'||mode==='cache'){
      assert.equal(await task,mode==='build'?'new':'old');
      assert.deepEqual(events,mode==='build'?['validate','begin','publish']:['validate','begin']);
    }else{
      await assert.rejects(task,/构建失败|扩展不符|配置已变化|镜像已变化/);
      assert.ok(!events.includes('begin')&&!events.includes('publish'));
    }
    assert.deepEqual([...images],[[image,mode==='build'?'new':mode==='cache-change'?'external':'old']]);
  });
}
function workspace(t){
  mkdirSync('.tools',{recursive:true});
  const dir=mkdtempSync('.tools/deploy-test-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('部署锁在 flock 子进程结束后仍互斥，释放后可重新获取',{skip:process.platform!=='linux'},t=>{
  const path=`${workspace(t)}/deploy.lock`;
  const release=acquireDeploymentLock(path);
  assert.equal(typeof release,'function');
  try{
    assert.equal(acquireDeploymentLock(path),null);
    assert.equal(spawnSync('flock',['-n',path,'true']).status,1);
  }finally{release()}
  assert.equal(spawnSync('flock',['-n',path,'true']).status,0);
});
for(const previous of [null,'old']){
  test(`基线保存失败恢复原索引：${previous??'首次部署'}`,t=>{
    const dir=workspace(t);
    commitBaseline(dir,'original',previous,read);
    assert.throws(()=>commitBaseline(dir,'new','next',read,(path,text)=>{
      if(path.endsWith('current.json'))throw Error('写入失败');
      saveFile(path,text);
    }),/写入失败/);
    assert.equal(read(`${dir}/latest`),previous);
    assert.equal(read(`${dir}/current.json`),'original');
  });
}
test('索引不可替换时不提交新版基线并清理临时文件',t=>{
  const dir=workspace(t);
  mkdirSync(`${dir}/latest`);
  assert.throws(()=>commitBaseline(dir,'new','next',()=>null));
  assert.deepEqual(readdirSync(dir),['latest']);
});
test('部署文件区分 systemd 单元与私有配置权限',{skip:process.platform==='win32'},t=>{
  const dir=workspace(t);
  const mask=process.umask(0o077);
  try{
    saveFile(`${dir}/unit`,'unit',0o644);
    saveFile(`${dir}/config`,'config');
    assert.equal(statSync(`${dir}/unit`).mode&0o777,0o644);
    assert.equal(statSync(`${dir}/config`).mode&0o777,0o600);
  }finally{process.umask(mask)}
});
test('备份中途失败只清理本次已创建的标签',()=>{
  const images=new Map([['php','A'],['nginx','B'],['previous','C']]);
  const docker=(type,cmd,...args)=>{
    if(cmd==='inspect')return images.get(args.at(-1));
    if(cmd==='tag'){
      if(args[0]==='nginx')throw Error('备份失败');
      images.set(args[1],images.get(args[0]));
    }
    if(cmd==='rm')images.delete(args.at(-1));
  };
  assert.throws(()=>withBackupTags(docker,tag=>{
    tag('php','A','temp-php');tag('nginx','B','temp-nginx');
  }),/备份失败/);
  assert.deepEqual([...images.keys()],['php','nginx','previous']);
  withBackupTags(docker,tag=>tag('php','A','complete'));
  assert.equal(images.get('complete'),'A');
});
