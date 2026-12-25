import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
export function extensionDefaults(yaml){
  const list=yaml.match(/PHP_EXTENSIONS:\s+(?:&php_extensions\s+)?\$\{PHP_EXTENSIONS:-([a-z0-9-]+)\}/)?.[1];
  if(list)return list.split('-');
  if(!yaml.includes('PHP_EXTENSIONS'))return 'gd-exif-zip-intl-bcmath-pcntl-sockets-imagick-memcached'.split('-');
  throw Error('无法读取 Compose 默认 PHP 扩展');
}
const yaml=read('compose.yaml');
export const legacyCompose=!yaml.includes('PHP_EXTENSIONS');
export const defaults=extensionDefaults(yaml);
export const legacyBuildArgs=legacyCompose?['--build-arg',`PHP_EXTENSIONS=${defaults.join('-')}`]:[];
export const optional=[...defaults,'soap','xsl'];
export const required=['pdo_mysql','mysqli','mbstring','curl','redis','Zend OPcache'];
export const phpQuery='echo json_encode([PHP_VERSION,get_loaded_extensions()]);';
export const extensionsFor=value=>!value?defaults:value==='none'?[]:value.split('-');
export function recipe(){
  const hash=createHash('sha256');
  for(const file of ['Dockerfile','extensions.sha256','local.ini','supervisord.conf'])
    hash.update(read('services/php/'+file).replaceAll('\r\n','\n')).update('\0');
  return hash.digest('hex');
}
export function verifyPHP([version,installed],expected,selected){
  if(version!==expected)throw Error(`PHP 版本不符：${version}，预期 ${expected}`);
  const missing=[...required,...selected].filter(n=>!installed.includes(n));
  const extra=optional.filter(n=>installed.includes(n)&&!selected.includes(n));
  if(missing.length||extra.length)throw Error([
    missing.length&&`缺少扩展：${missing.join(', ')}`,
    extra.length&&`多余扩展：${extra.join(', ')}`
  ].filter(Boolean).join('；')+'。请勾选强制重新编译');
}
