import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {readFile,writeFile,rename,unlink} from 'node:fs/promises';

const derive=promisify(scrypt);
const random=()=>randomBytes(24).toString('hex');
export async function createAuth(file,bootstrap){
  let saved;
  try{
    saved=JSON.parse(await readFile(file,'utf8'));
    if(!saved||!/^[a-f0-9]{48}$/.test(saved.salt)||!/^[a-f0-9]{64}$/.test(saved.hash))
      throw Error('管理密码文件格式错误');
  }catch(e){if(e.code!=='ENOENT')throw e}
  const sessions=new Map();
  let busy=false,failures=0,retryAt=0;
  function valid(key){
    return (!saved&&key===bootstrap)||sessions.get(key)>Date.now();
  }
  async function verify(password){
    if(typeof password!=='string'||password.length>128)return false;
    if(!saved)return password===bootstrap;
    return timingSafeEqual(await derive(password,saved.salt,32),Buffer.from(saved.hash,'hex'));
  }
  async function handle(route,key,body,send){
    if(route==='logout'){
      sessions.delete(key);
      return send(200,{});
    }
    if(route==='password'&&!valid(key))return send(401,{error:'请重新登录'});
    if(busy||Date.now()<retryAt)return send(429,{error:'请稍后再试'});
    busy=true;
    try{
      if(!await verify(body?.password)){
        if(++failures>=5){retryAt=Date.now()+30000;failures=0}
        return send(route==='login'?401:400,{error:'管理密码或访问码不正确'});
      }
      failures=0;
      if(route==='login'){
        const token=random();
        if(sessions.size>=64)sessions.delete(sessions.keys().next().value);
        sessions.set(token,Date.now()+12*3600000);
        return send(200,{token});
      }
      const next=body.newPassword;
      if(typeof next!=='string'||[...next.trim()].length<8||next.length>128||next===body.password||next===bootstrap)
        return send(400,{error:'请输入不同的新密码，长度为 8–128 位'});
      const salt=random();
      const record={salt,hash:(await derive(next,salt,32)).toString('hex')};
      const tmp=`${file}.${random()}`;
      try{
        await writeFile(tmp,JSON.stringify(record),{mode:0o600,flag:'wx'});
        await rename(tmp,file);
      }catch{
        await unlink(tmp).catch(()=>{});
        return send(500,{error:'无法保存密码，请检查项目目录写入权限'});
      }
      saved=record;
      sessions.clear();
      send(200,{});
    }finally{busy=false}
  }
  return {valid,handle,get busy(){return busy},get configured(){return !!saved}};
}
