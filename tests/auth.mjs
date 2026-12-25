import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createAuth} from '../panel/auth.mjs';

test('首次设密、校验旧密码、撤销会话及重启登录',async t=>{
  const dir=await mkdtemp('.env.auth-test-');
  t.after(()=>rm(dir,{recursive:true}));
  const file=`${dir}/password`,code=randomUUID(),password='中文'+randomUUID().slice(0,6);
  let auth=await createAuth(file,code);
  async function call(route,key,body,expected){
    let result;
    await auth.handle(route,key,body,(status,data)=>{
      assert.equal(status,expected);
      result=data;
    });
    assert.ok(result);
    return result.token;
  }
  const session=await call('login','',{password:code},200);
  await call('password','',{password:code,newPassword:password},401);
  await call('password',session,{password:code,newPassword:password.slice(1)},400);
  const saving=call('password',session,{password:code,newPassword:password},200);
  assert.equal(auth.busy,true);
  await saving;
  assert.equal(auth.busy,false);
  assert.equal(auth.valid(session),false);
  assert.equal(auth.valid(code),false);
  assert.ok(!(await readFile(file,'utf8')).includes(password));
  auth=await createAuth(file,code);
  await call('login','',{password:code},401);
  const key=await call('login','',{password},200);
  await call('password',key,{password:code,newPassword:randomUUID()},400);
  assert.ok(auth.valid(key));
  await call('logout',key,{},200);
  assert.equal(auth.valid(key),false);
});
