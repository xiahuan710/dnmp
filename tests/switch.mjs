import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {coreServices,switchVersion} from '../panel/switch.mjs';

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

for(const failure of ['build','http','cancel','version','save','none']){
  test(`切换 PHP：${failure}`,async()=>{
    const calls=[],job={},images=new Map();
    let saved=false;
    const services={php:{state:'running',id:'a'},supervisor:{state:'running',id:'b'},nginx:{state:'running',port:8080}};
    const promise=switchVersion({
      name:'php',old:'8.6.1',value:'8.5.14',key:'PHP_VERSION',job,
      inspect:async()=>services,
      engine:async args=>{
        if(args[0]==='container')return `image-${args.at(-1)}`;
        if(args[1]==='tag')images.set(args[3],args[2]);
      },
      run:async(args,env)=>{
        calls.push({args,env});
        if(args[0]===failure)throw Error('构建失败');
      },
      actual:async()=>failure==='version'?'8.6.1':'8.5.14',
      check:async port=>{
        assert.equal(port,8080);
        if(failure==='http')throw Error('HTTP 失败');
        if(failure==='cancel')job.cancelled=true;
      },
      commit:async()=>{
        if(failure==='save')throw Error('配置冲突');
        saved=true;
      }
    });
    if(failure==='none')await promise;
    else await assert.rejects(promise,failure==='build'?/构建失败/:/已恢复/);
    assert.equal(saved,failure==='none');
    assert.equal(calls.filter(c=>c.args[0]==='build').length,1);
    const ups=calls.filter(c=>c.args[0]==='up');
    assert.equal(ups.length,failure==='build'?0:failure==='none'?1:2);
    if(ups.length===2){
      const {args,env}=ups[1];
      assert.ok(args.includes('--no-build')&&args.includes('never'));
      assert.equal(images.get(env.DNMP_PHP_IMAGE),'image-a');
      assert.equal(images.get(env.DNMP_SUPERVISOR_IMAGE),'image-b');
    }
  });
}
