import test from 'node:test';
import assert from 'node:assert/strict';
import {latest,compare,checkUpdates,updateService,snapshotVersions} from '../panel/updates.mjs';
import {parseEnv} from 'node:util';

test('部署恢复点同步已确认的组件、PHP 阶段和扩展，保留其他基线设置',()=>{
  const original='PHP_VERSION=8.6.1\nPHP_EXTENSIONS=gd\nREDIS_VERSION=8.12.1\nHTTP_PORT=8080\n';
  const live='PHP_VERSION=8.6.2\nDNMP_PHP_STAGE=modern\nREDIS_VERSION=8.12.2\nDNMP_NODE_VERSION=26.15.2\nPHPMYADMIN_WEB_VERSION=1.31.12\nHTTP_PORT=8090\n';
  const services=Object.fromEntries(['php','redis','node','phpmyadmin-web'].map(n=>[n,{image:n+':test'}]));
  const result=parseEnv(snapshotVersions(original,live,services,(name,image)=>name!=='redis'&&image===name+':test'));
  assert.deepEqual({...result},{PHP_VERSION:'8.6.2',PHP_EXTENSIONS:'',DNMP_PHP_STAGE:'modern',
    REDIS_VERSION:'8.12.1',DNMP_NODE_VERSION:'26.15.2',PHPMYADMIN_WEB_VERSION:'1.31.12',HTTP_PORT:'8080'});
});

test('同分支按数字排序，排除预发布、跨分支及不同镜像类型',()=>{
  assert.equal(latest(['1.2.9-alpine','1.2.10-alpine','1.2.11-rc-alpine','1.2.12','1.3.0-alpine','latest'],
    '1.2.8','-alpine'),'1.2.10');
  assert.equal(latest(['26.10.0','26.10.0.2'],'26.10.0.1',''),'26.10.0.2');
  assert.ok(compare('26.10.0','26.10.0.1')<0);
});

test('检测失败不影响其他组件，不把未知版本标记为最新',async()=>{
  const rows=await checkUpdates({services:{
    php:{image:'demo-php:8.6.1',build:{args:{PHP_VERSION:'8.6.1'}}},
    redis:{image:'redis:8.12.2-alpine'},mysql:{image:'mysql:5.7.44'}
  }},{php:'8.6.1'},async repo=>{
    if(repo==='redis')throw Error('timeout');
    return ['8.6.2-fpm-alpine3.25','8.6.3-fpm-alpine3.26'];
  });
  assert.equal(rows.php.value,'8.6.2');
  assert.match(rows.redis.message,/失败/);
  assert.match(rows.mysql.message,/未找到/);
});

for(const reason of ['inspect','absent-inspect','old-tag','cancel','replaced','created','stopped']){
  test(`更新预检失败不重建原容器、不写配置：${reason}`,async()=>{
    const job={},offer={previous:'redis:8.12.1-alpine',image:'redis:8.12.2-alpine',current:'8.12.1',value:'8.12.2'};
    let pulled=false;
    const actions=[];
    const task=updateService({name:'redis',offer,job,text:'',save:async()=>actions.push('save'),
      inspect:async()=>reason==='absent-inspect'||(!pulled&&reason==='created')?{}:{redis:{
        id:pulled&&reason==='replaced'?'new':'old',state:pulled&&reason==='stopped'?'exited':'running',image:offer.previous}},
      engine:async args=>{
        if(args.at(-1)===offer.image){
          if(reason.endsWith('inspect'))throw Error('读取镜像失败');
          if(reason==='cancel')job.cancelled=true;
        }
        if(pulled&&reason==='old-tag'&&args.at(-1)===offer.previous)return 'sha256:changed';
        return 'sha256:original';
      },
      compose:async(args,env)=>{
        if(args[0]==='config')return JSON.stringify({services:{redis:{image:env.REDIS_VERSION?offer.image:offer.previous}}});
        if(args[0]==='pull')pulled=true;
        else actions.push(args[0]);
      }});
    await assert.rejects(task,/读取镜像失败|操作已取消|容器已变化|旧镜像标签已变化/);
    assert.deepEqual(actions,[]);
  });
}

for(const change of ['tag','container']){
  test(`无容器更新提交前发生变化：${change}`,async()=>{
    const offer={previous:'redis:8.12.1-alpine',image:'redis:8.12.2-alpine',current:'8.12.1',value:'8.12.2'};
    let reads=0;
    await assert.rejects(updateService({name:'redis',offer,job:{},text:'',save:assert.fail,
      compose:async(args,env)=>{
        if(args[0]==='config')return JSON.stringify({services:{redis:{image:env.REDIS_VERSION?offer.image:offer.previous}}});
        assert.equal(args[0],'pull');
      },
      engine:async()=>++reads>1&&change==='tag'?'external':'target',
      inspect:async()=>reads>1&&change==='container'?{redis:{id:'other'}}:{}
    }),change==='tag'?/目标镜像标签已变化/:/容器已创建/);
  });
}

for(const state of ['running','exited','absent','save-failure']){
  test(`更新 Redis 并保持启停状态：${state}`,async()=>{
    const offer={previous:'redis:8.12.1-alpine',image:'redis:8.12.2-alpine',current:'8.12.1',value:'8.12.2'};
    let image=offer.previous,saved,changes=0;
    const task=updateService({name:'redis',offer,job:{},text:'OTHER=1\n',
      inspect:async()=>state==='absent'?{}:{redis:{state:state==='exited'?'exited':'running',image,id:'container'}},
      engine:async args=>args[0]==='container'?image:args.at(-1),
      compose:async(args,env)=>{
        const ref=env.REDIS_VERSION===offer.value?offer.image:offer.previous;
        if(args[0]==='config')return JSON.stringify({services:{redis:{image:ref}}});
        if(args[0]==='up'){
          assert.equal(args.includes('--no-start'),state==='exited');
          assert.ok(args.includes('--no-deps'));
          changes++;image=ref;
        }
      },
      save:async(_,next)=>{if(state==='save-failure')throw Error('冲突');saved=next}
    });
    if(state==='save-failure'){
      await assert.rejects(task,/冲突.*已恢复/);
      assert.equal(image,offer.previous);
      assert.equal(changes,2);
    }else{
      await task;
      assert.equal(changes,state==='absent'?0:1);
      assert.equal(saved,'OTHER=1\nREDIS_VERSION=8.12.2\n');
    }
  });
}
