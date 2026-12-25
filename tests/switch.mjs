import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {coreServices,switchVersion,preparePHP,updateSetting,checkMysql} from '../panel/switch.mjs';
import {verifyPHP,required,extensionDefaults,defaults} from '../panel/php.mjs';

test('旧 Compose 固定扩展兼容，新配置格式错误时明确报错',()=>{
  assert.deepEqual(extensionDefaults('services:\n  php:\n    image: php:8.6'),defaults);
  assert.throws(()=>extensionDefaults('PHP_EXTENSIONS: ???'),/无法读取/);
});

test('MySQL 各系列仅允许匹配的独立数据卷',()=>{
  for(const [version,source] of [['26.10.0.1','mysql26'],['9.7.4.1','mysql97'],['8.4.13.1','mysql84'],['8.0.46','mysql80'],['5.7.44','mysql57']]){
    const mount={type:'volume',source,target:'/var/lib/mysql'};
    const model={name:'demo',services:{mysql:{image:`mysql:${version}`,volumes:[mount]}},volumes:{[source]:{name:`demo_${source}`}}};
    checkMysql(model);
    model.volumes[source].name='unrelated';
    assert.throws(()=>checkMysql(model),/不匹配/);
    model.volumes[source].name=`demo_${source}`;
    mount.source=source==='mysql26'?'mysql80':'mysql26';
    assert.throws(()=>checkMysql(model),/不匹配/);
  }
});

for(const mode of ['cache','rebuild','external'])test(`回滚保留正式标签及容器原始镜像：${mode}`,async()=>{
  const rebuild=mode!=='cache';
  const source='demo-php:8.6.1',images=new Map([[source,'B']]),job={};
  const services={php:{id:'A',image:source,state:'running'},supervisor:{id:'B',image:source,state:'running'}};
  await assert.rejects(switchVersion({
    name:'php',key:'PHP_VERSION',old:'8.6.1',value:rebuild?'8.6.1':'8.5.14',job:{...job,rebuild},
    inspect:async()=>services,
    engine:async a=>{
      if(a[0]==='container')return a.at(-1);
      if(a[1]==='inspect')return images.get(a.at(-1));
      if(a[1]==='tag')images.set(a[3],images.get(a[2])||a[2]);
      if(a[1]==='rm')images.delete(a[2]);
      if(a[1]==='ls')return 'T';
    },
    run:async(a,env)=>{
      if(a.includes('--images'))return env.DNMP_PHP_IMAGE||(rebuild?source:'demo-php:8.5.14');
      if(a[0]==='build')images.set(env.DNMP_PHP_IMAGE,'T');
      if(a[0]!=='up')return;
      if(!env.DNMP_PHP_IMAGE){
        if(mode==='external')images.set(source,'external');
        services.php.id=services.supervisor.id='T';
        throw Error('启动失败');
      }
      services.php.image=env.DNMP_PHP_IMAGE;
      services.php.id=images.get(services.php.image);
      services.supervisor.image=env.DNMP_SUPERVISOR_IMAGE;
      services.supervisor.id=images.get(services.supervisor.image);
    }
  }),/已恢复/);
  assert.equal(services.php.id,'A');
  assert.equal(services.supervisor.id,'B');
  assert.equal(images.get(source),mode==='external'?'external':'B');
  assert.equal(images.get(services.php.image),'A');
  if(mode!=='external')assert.equal(services.supervisor.image,source);
  assert.equal(images.get(services.supervisor.image),'B');
  assert.equal(images.size,mode==='external'?3:2);
});

test('备份扩展设置保留位置及换行',async()=>{
  const template=await readFile('.env.example','utf8');
  for(const text of [template,template.replace(/\r?\n/g,'\r\n')]){
    assert.equal(updateSetting(text,'PHP_EXTENSIONS',''),text);
    assert.equal(updateSetting(text,'PHP_EXTENSIONS','soap'),text.replace('PHP_EXTENSIONS=','PHP_EXTENSIONS=soap'));
  }
});
test('镜像必须匹配版本和完整可选扩展集合',()=>{
  const info=['8.6.1',[...required,'gd','Core']];
  verifyPHP(info,'8.6.1',['gd']);
  assert.throws(()=>verifyPHP(info,'8.6.1',[]),/多余扩展/);
  assert.throws(()=>verifyPHP(info,'8.6.1',['soap']),/缺少扩展/);
  assert.throws(()=>verifyPHP(info,'8.5.14',['gd']),/版本不符/);
});
test('强制编译忽略缓存并复核新镜像',async()=>{
  const calls=[];
  let staged;
  await preparePHP({rebuild:true},async (args,env)=>{
    if(args.includes('--images'))return env.DNMP_PHP_IMAGE||'php:test';
    staged=env.DNMP_PHP_IMAGE;
    calls.push(args);
  },async args=>args[1]==='inspect'?'built':calls.push(args),{},image=>calls.push(image));
  assert.match(staged,/^dnmp-build:/);
  assert.deepEqual(calls,[['build','--no-cache','php'],staged,['image','tag',staged,'php:test'],['image','rm',staged]]);
});

for(const reason of ['取消','容器变化']){
  test(`强制构建后${reason}：清理临时镜像，不发布正式标签`,async()=>{
    const job={rebuild:true},calls=[];
    let staged;
    await assert.rejects(preparePHP(job,async (args,env)=>{
      if(args.includes('--images'))return env.DNMP_PHP_IMAGE||'php:test';
      staged=env.DNMP_PHP_IMAGE;
    },async args=>args[1]==='inspect'?'built':calls.push(args),{},async image=>assert.equal(image,staged),async()=>{
      if(reason==='取消')job.cancelled=true;
      else throw Error(reason);
    }),new RegExp(reason));
    assert.deepEqual(calls,[['image','rm',staged]]);
  });
}

test('校验期间缓存镜像被替换时不复用',async()=>{
  let id='old';
  await assert.rejects(preparePHP({},async()=> 'php:test',async()=>id,{},()=>{id='other'}),/缓存镜像已变化/);
});

test('PHP 镜像准备完成时收到取消，不进入重建或容器回滚',async()=>{
  const job={},commands=[];
  await assert.rejects(switchVersion({
    name:'php',key:'PHP_VERSION',value:'8.5.14',old:'8.6.1',job,
    inspect:async()=>({}),engine:async()=>'cached',
    validate:async()=>{job.cancelled=true},
    run:async args=>{commands.push(args[0]);if(args.includes('--images'))return 'demo-php:8.5.14'}
  }),/操作已取消/);
  assert.deepEqual(commands,['config','config']);
});

for(const rebuild of [false,true]){
  test(`其他版本校验失败不覆盖已更新的原标签：rebuild=${rebuild}`,async()=>{
    const source='demo:old',images=new Map([[source,'newer']]);
    await assert.rejects(switchVersion({
      name:'php',key:'PHP_VERSION',old:'8.6.1',value:'8.5.14',job:{rebuild},
      inspect:async()=>({php:{id:'a',state:'running',image:source}}),
      engine:async a=>{
        if(a[0]==='container')return 'running';
        if(a[1]==='inspect')return images.get(a.at(-1));
        if(a[1]==='tag')images.set(a[3],images.get(a[2])||a[2]);
        if(a[1]==='rm')images.delete(a[2]);
        if(a[1]==='ls')return 'cached';
      },
      run:async (a,env)=>{assert.ok(['config','build'].includes(a[0]));return env.DNMP_PHP_IMAGE||'demo:target'},
      validate:async()=>{throw Error('扩展不符')}
    }),/扩展不符/);
    assert.deepEqual([...images],[[source,'newer']]);
  });
}

test('原版本重新编译后校验失败：恢复标签且不替换容器',async()=>{
  const source='dnmp-php:8.6.1',images=new Map([[source,'original']]);
  await assert.rejects(switchVersion({
    name:'php',key:'PHP_VERSION',value:'8.6.1',old:'8.6.1',job:{rebuild:true},
    inspect:async()=>({php:{id:'a',state:'running',image:source}}),
    engine:async args=>{
      if(args[0]==='container')return 'original';
      if(args[1]==='inspect')return images.get(args.at(-1));
      if(args[1]==='tag')images.set(args[3],images.get(args[2]));
      if(args[1]==='rm'){
        await new Promise(resolve=>setImmediate(resolve));
        images.delete(args[2]);
      }
    },
    run:async (args,env)=>{
      if(args[0]==='config')return env.DNMP_PHP_IMAGE||source;
      assert.equal(args[0],'build');
      images.set(env.DNMP_PHP_IMAGE,'new');
    },
    validate:async()=>{throw Error('扩展不符')}
  }),/扩展不符/);
  assert.deepEqual([...images],[[source,'original']]);
});

test('按扩展组合查找镜像，查询失败时不构建',async()=>{
  const run=async(args,env)=>{
    assert.deepEqual(args,['config','--images','php']);
    return `dnmp-php:8.5.14-${env.PHP_EXTENSIONS}`;
  };
  await assert.rejects(preparePHP({},run,async args=>{
    assert.equal(args.at(-1),'dnmp-php:8.5.14-bcmath-soap');
    throw Error('Docker 不可用');
  },{PHP_EXTENSIONS:'bcmath-soap'}),/Docker 不可用/);
});

test('按应用数据库管理核心服务，外部数据库不参与启停',()=>{
  for(const db of ['mysql','mariadb'])assert.deepEqual(coreServices(db),[db,'redis','php','nginx']);
  assert.deepEqual(coreServices('db.example.org'),['redis','php','nginx']);
});

test('默认版本与构建配置一致',async()=>{
  const versions=JSON.parse(await readFile('panel/versions.json'));
  const env=await readFile('.env.example','utf8'), compose=await readFile('compose.yaml','utf8');
  for(const [name,[version]] of Object.entries(versions)){
    const key=name.toUpperCase()+'_VERSION';
    assert.ok(env.split(/\r?\n/).includes(`${key}=${version}`));
    const defaults=[...compose.matchAll(new RegExp(`\\$\\{${key}:-([^}]+)}`,'g'))];
    assert.ok(defaults.length&&defaults.every(m=>m[1]===version));
  }
});

for(const initial of ['exited','absent','restore-failed','wrong-image']){
  test(`重建 PHP 后保存失败：${initial}`,async()=>{
    const calls=[],removed=[];
    const before=initial==='absent'?{}:{php:{id:'php',image:'original',state:'exited'}};
    await assert.rejects(switchVersion({
      name:'php',old:'8.6.1',value:'8.5.14',key:'PHP_VERSION',job:{},
      inspect:async()=>calls.at(-1)?.[0]==='exec'?{php:{id:'new',state:'running'}}:before,actual:async()=>'8.5.14',
      engine:async args=>{
        if(initial==='wrong-image'&&args[0]==='container'&&calls.at(-1)?.includes('--no-start'))return 'sha256:unexpected';
        if(args[1]==='rm')removed.push(args[2]);
        return 'sha256:original';
      },
      run:async args=>{
        calls.push(args);
        if(args.includes('--images'))return 'dnmp-php:8.5.14';
        if(initial==='restore-failed'&&args.includes('--no-start'))throw Error('创建失败');
      },
      commit:async()=>{throw Error('保存失败')}
    }),['restore-failed','wrong-image'].includes(initial)?/恢复失败.*保留镜像 dnmp-rollback:/:/保存失败.*已恢复/);
    assert.equal(calls.at(-1)[0],initial==='absent'?'rm':'up');
    if(initial!=='absent')assert.ok(calls.at(-1).includes('--no-start')&&calls.at(-1).includes('--no-deps'));
    assert.equal(calls.at(-1).at(-1),'php');
    assert.equal(removed.length,initial==='exited'?1:0);
  });
}

for(const [name,state] of [['supervisor','paused'],['nginx','restarting'],['openresty','paused'],['tengine','paused']]){
  test(`切换前阻止 ${name} ${state}`,async()=>{
    await assert.rejects(switchVersion({
      name:'php',job:{},inspect:async()=>({[name]:{state}}),
      run:assert.fail,engine:assert.fail
    }),new RegExp(`${name}.*${state}`));
  });
}

for(const change of [{state:'exited'},{id:'replacement'}]){
  test(`准备镜像时 Supervisor 变化 ${JSON.stringify(change)}，不重建也不覆盖标签`,async()=>{
    const services={supervisor:{state:'running',id:'worker',image:'demo:old'}};
    const calls=[];
    await assert.rejects(switchVersion({
      name:'php',key:'PHP_VERSION',value:'8.5.14',job:{},inspect:async()=>services,
      engine:async a=>{calls.push(a);return 'old'},
      run:async a=>{assert.equal(a[0],'config');return 'demo:new'},
      validate:async()=>Object.assign(services.supervisor,change)
    }),/supervisor.*已变化/);
    assert.equal(calls.filter(a=>a[1]==='tag').length,1);
    assert.equal(calls.at(-1)[1],'rm');
  });
}

for(const mutation of [{state:'exited'},{id:'other'}]){
  test(`PHP 重建期间代理变化，回滚只重启未变化的代理：${JSON.stringify(mutation)}`,async()=>{
    const services={php:{id:'p',state:'running',image:'php:old'},nginx:{id:'n',state:'running',port:80},
      tengine:{id:'t',state:'running',port:81}};
    const restarts=[],checks=[];
    await assert.rejects(switchVersion({
      name:'php',old:'8.6.1',value:'8.5.14',key:'PHP_VERSION',job:{},
      inspect:async()=>services,engine:async()=> 'same',actual:async()=> '8.5.14',
      run:async(args,env)=>{
        if(args.includes('--images'))return 'php:new';
        if(args[0]==='up'&&!env.DNMP_PHP_IMAGE)Object.assign(services.nginx,mutation);
        if(args[0]==='restart')restarts.push(args.slice(1));
      },check:async port=>checks.push(port),commit:assert.fail
    }),/已恢复 PHP.*未重启.*nginx/);
    assert.deepEqual(restarts,[['tengine']]);
    assert.deepEqual(checks,[81]);
  });
}

for(const failure of ['build','http','cancel','version','image','cache-runtime','save','none']){
  test(`切换 PHP：${failure}`,async()=>{
    const calls=[],job={},images=new Map();
    let saved=false,checks=0;
    const services={php:{state:'running',id:'a',image:'dnmp-php:8.6.1'},supervisor:{state:'running',id:'b',image:'dnmp-php:8.6.1'},nginx:{state:'running',port:8080,image:'nginx:1.31.11-alpine'}};
    const promise=switchVersion({
      name:'php',old:'8.6.1',value:'8.5.14',key:'PHP_VERSION',job,
      inspect:async()=>services,
      engine:async args=>{
        if(args[1]==='ls')return ['http','cache-runtime'].includes(failure)?'cached':'';
        if(args[0]==='container'){
          if(failure==='cache-runtime'&&calls.filter(c=>c.args[0]==='up').length===1)return 'sha256:other';
          if(failure==='image'&&args.at(-1)==='b'&&calls.filter(c=>c.args[0]==='up').length===1)return 'sha256:worker';
          return 'sha256:php';
        }
        if(args[1]==='inspect')return 'sha256:php';
        if(args[1]==='tag')images.set(args[3],args[2]);
      },
      run:async(args,env)=>{
        calls.push({args,env});
        if(args.includes('--images'))return env.DNMP_PHP_IMAGE||'dnmp-php:8.5.14';
        if(args[0]===failure)throw Error('构建失败');
      },
      actual:async()=>failure==='version'?'8.6.1':'8.5.14',
      check:async port=>{
        assert.equal(port,8080);
        if(++checks===1&&failure==='http')throw Error('HTTP 失败');
        if(failure==='cancel')job.cancelled=true;
      },
      commit:async()=>{
        if(failure==='save')throw Error('配置冲突');
        saved=true;
      }
    });
    if(failure==='none')await promise;
    else await assert.rejects(promise,failure==='build'?/构建失败/:failure==='cache-runtime'?/实际镜像.*已恢复/:/已恢复/);
    assert.equal(saved,failure==='none');
    assert.equal(calls.filter(c=>c.args[0]==='build').length,['http','cache-runtime'].includes(failure)?0:1);
    const ups=calls.filter(c=>c.args[0]==='up');
    assert.equal(ups.length,failure==='build'?0:failure==='none'?1:2);
    if(ups.length===2){
      assert.equal(checks,['version','image','cache-runtime'].includes(failure)?1:2);
      const {args,env}=ups[1];
      assert.ok(args.includes('--no-build')&&args.includes('never'));
      assert.equal(env.DNMP_PHP_IMAGE,'dnmp-php:8.6.1');
      assert.equal(env.DNMP_SUPERVISOR_IMAGE,'dnmp-php:8.6.1');
    }
  });
}

for(const mode of ['unchanged','same-tag','external','external-after-pull','wrong-runtime']){
  test(`Nginx 回滚：${mode}`,async()=>{
    const source='nginx:1.31.11-alpine',images=new Map([[source,'sha256:original']]);
    const same=mode==='same-tag'||mode==='external-after-pull';
    const external=mode.startsWith('external');
    const target=same?source:'nginx:1.30.9-alpine';
    const version=same?'1.31.11':'1.30.9';
    const restored=[];
    let applied=false;
    await assert.rejects(switchVersion({
      name:'nginx',old:'1.31.11',value:version,key:'NGINX_VERSION',job:{},
      inspect:async()=>({php:{state:'running'},nginx:{state:'running',id:'n',image:source,port:8080}}),
      engine:async args=>{
        if(args[0]==='container'){
          if(applied&&!restored.length)return mode==='wrong-runtime'?'sha256:other':'sha256:new';
          return args[3]==='{{.Image}}'?'sha256:original':'sha256:platform-manifest';
        }
        if(args[1]==='inspect')return images.get(args.at(-1));
        if(args[1]==='rm')return images.delete(args[2]);
        if(!images.has(args[2]))throw Error('No such image');
        images.set(args[3],images.get(args[2]));
      },
      run:async(args,env)=>{
        if(args.includes('--images'))return target;
        if(args[0]==='pull')images.set(target,'sha256:new');
        if(args[0]==='up')applied=true;
        if(args[0]==='up'&&!env.DNMP_NGINX_IMAGE&&external)images.set(source,'sha256:external');
        if(args[0]==='up'&&env.DNMP_NGINX_IMAGE)restored.push([env.DNMP_NGINX_IMAGE,images.get(env.DNMP_NGINX_IMAGE)]);
      },
      actual:async()=>version,check:async()=>{if(!restored.length)throw Error('FastCGI 失败')},
      commit:async()=>assert.fail()
    }),mode==='wrong-runtime'?/实际镜像.*已恢复/:/FastCGI 失败.*已恢复/);
    assert.deepEqual(restored.map(r=>r[1]),['sha256:original']);
    assert.equal(images.get(source),external?'sha256:external':'sha256:original');
    assert.equal(images.size,(same?1:2)+Number(external));
    assert.equal(images.get(restored[0][0]),'sha256:original');
  });
}
