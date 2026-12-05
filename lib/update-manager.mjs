import { readFileSync,mkdirSync,cpSync,rmSync,existsSync,openSync,closeSync,writeFileSync,unlinkSync } from 'node:fs';
import { join,dirname,isAbsolute,relative,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir,tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { checkForUpdates,compareVersions,createUpdateFetcher,isPackageVersion,projectInfo } from './updates.mjs';
import { atomicJson,installationPaths,maintenancePaths,assertOwnedPath,assertPinnedPath,installPlugin,recoverInterruptedInstall } from './lifecycle.mjs';
import { decodePackage,sha256 } from './package.mjs';
import { verifyRendererReadiness, waitForRuntime } from './runtime-control.mjs';
import { resolveEffectiveProxyUrl } from './proxy.mjs';

function readWorkerLogSummary(paths){
  try{
    const logPath=assertPinnedPath(paths,join(paths.data,'update-worker.log'));
    if(!existsSync(logPath))return '';
    const lines=readFileSync(logPath,'utf8').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
    const preferred=[...lines].reverse().find(line=>/^(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|ERR_[A-Z0-9_]+):/i.test(line));
    return (preferred||lines.at(-1)||'').slice(0,180);
  }catch{return '';}
}
function isLockedWorkerDead(paths){
  try{
    const lockPath=assertPinnedPath(paths,join(paths.data,'update.lock'));
    if(!existsSync(lockPath))return false;
    const lock=JSON.parse(readFileSync(lockPath,'utf8'));
    if(!Number.isInteger(lock?.pid)||lock.pid<=0||lock.pid===process.pid)return false;
    try{process.kill(lock.pid,0);return false;}catch(e){return e?.code==='ESRCH';}
  }catch{return false;}
}
export async function updateStatus(home=homedir(),currentVersion=''){
  try{
    const paths=maintenancePaths(home),statePath=assertPinnedPath(paths,join(paths.data,'update-state.json'));
    let value;
    try { value=JSON.parse(readFileSync(statePath,'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (await recoverInterruptedInstall(paths)) {
      const recovered = {status:'rolled-back',version:value?.version,error:'已恢复中断的安装',at:Date.now()};
      writeState(paths,recovered);
      return recovered;
    }
    if (!value) return {status:'idle'};
    if(['preparing','downloading','verifying','installing'].includes(value.status)){
      if(Date.now()-value.at>180000)return{status:'failed',version:value.version,error:'更新超时'};
      if(Date.now()-value.at>5000&&isLockedWorkerDead(paths)){
        const summary=readWorkerLogSummary(paths);
        return{status:'failed',version:value.version,error:summary?`更新进程异常退出: ${summary}`:'更新进程异常退出',at:value.at};
      }
    }
    if(value.status==='completed'&&currentVersion&&value.version&&compareVersions(currentVersion,value.version)>=0){
      try{unlinkSync(assertPinnedPath(paths,statePath));}catch{}
      return{status:'idle'};
    }
    if(['failed','rolled-back'].includes(value.status)&&((currentVersion&&value.version&&compareVersions(currentVersion,value.version)>=0)||Date.now()-value.at>600000)){
      try{unlinkSync(assertPinnedPath(paths,statePath));}catch{}
      return{status:'idle'};
    }
    return value;
  }catch{return{status:'idle'};}
}
function writeState(paths,value){atomicJson(assertPinnedPath(paths,join(paths.data,'update-state.json')),{...value,at:Date.now()});}
export function updateState(home,value){writeState(maintenancePaths(home),value);}
function updateLock(paths){return assertPinnedPath(paths,join(paths.data,'update.lock'));}
function unlock(paths,nonce){if(!nonce||!paths)return;try{const path=assertPinnedPath(paths,join(paths.data,'update.lock'));if(JSON.parse(readFileSync(path,'utf8')).nonce===nonce)unlinkSync(path);}catch{}}
function lockUpdate(paths){
  const path=updateLock(paths),nonce=randomUUID();mkdirSync(paths.data,{recursive:true});let handle;
  try{handle=openSync(path,'wx');}catch(error){if(error.code!=='EEXIST')throw error;const previous=JSON.parse(readFileSync(path,'utf8'));let alive=true;try{process.kill(previous.pid,0);}catch(e){if(e.code==='ESRCH')alive=false;}if(alive)throw Error('更新正在进行');unlinkSync(path);handle=openSync(path,'wx');}
  writeFileSync(handle,JSON.stringify({pid:process.pid,nonce}));closeSync(handle);return nonce;
}
const readyPath = planPath => join(dirname(planPath), 'worker-ready.json');
const grantPath = planPath => join(dirname(planPath), 'worker-grant.json');
const HANDSHAKE_TIMEOUT_MS = 15000;
const psLiteral = value => "'" + value.replaceAll("'", "''") + "'";
const psEncoded = source => Buffer.from(source, 'utf16le').toString('base64');

async function waitForWorkerFile(path, nonce, timeoutMs, accept, signal) {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'));
      if (value?.nonce === nonce && accept(value)) return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(50, undefined, { signal });
  } while (Date.now() < deadline);
  throw Error('更新进程启动确认超时');
}

export async function launchWindowsUpdateWorker(script, planPath, home, {
  spawnProcess = spawn, execPath = process.execPath, env = process.env, timeoutMs = HANDSHAKE_TIMEOUT_MS
} = {}) {
  const paths = maintenancePaths(home);
  const { lockNonce } = JSON.parse(readFileSync(planPath, 'utf8'));
  const log = assertPinnedPath(paths, join(paths.data, 'update-worker.log'));
  const powershell = join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const runWorker = `
$ErrorActionPreference = 'Stop'
$log = ${psLiteral(log)}
try {
  $broker = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
  $parent = Get-Process -Id $broker.ParentProcessId
  $desktopExplorer = Join-Path $env:SystemRoot 'explorer.exe'
  if ($parent.Path -ne $desktopExplorer -or $parent.SessionId -ne (Get-Process -Id $PID).SessionId) {
    throw 'Windows update broker was not created by desktop Explorer'
  }
  Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
  $env:ELECTRON_RUN_AS_NODE = '1'
  $env:NODE_USE_ENV_PROXY = '0'
  $script = ${psLiteral(script)}
  $plan = ${psLiteral(planPath)}
  $exe = ${psLiteral(execPath)}
  $workerArgs = '"{0}" "{1}"' -f $script, $plan
  $worker = Start-Process -FilePath $exe -ArgumentList $workerArgs -WindowStyle Hidden -WorkingDirectory ([System.IO.Path]::GetTempPath()) -RedirectStandardError $log -PassThru
  $worker.WaitForExit()
  if (Test-Path -LiteralPath $plan) {
    $recovery = Start-Process -FilePath $exe -ArgumentList ($workerArgs + ' --recover') -WindowStyle Hidden -WorkingDirectory ([System.IO.Path]::GetTempPath()) -PassThru
    $recovery.WaitForExit()
  }
} catch { Add-Content -LiteralPath $log -Value $_.Exception.Message }
`;
  // The worker inherits Explorer's jobs through the broker, outside the sidecar process tree.
  const shellArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + psEncoded(runWorker);
  const delegate = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
$desktop = $shell.Windows().FindWindowSW(0, 0, 8, [ref]0, 1)
if ($null -eq $desktop) { throw 'Explorer desktop shell unavailable' }
$desktop.Document.Application.ShellExecute(${psLiteral(powershell)}, ${psLiteral(shellArgs)}, '', 'open', 0)
`;
  const child = spawnProcess(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', psEncoded(delegate)], {
    cwd: tmpdir(), env, windowsHide: true, stdio: 'ignore'
  });
  let failed;
  const launchFailure = new Promise((_, reject) => { failed = reject; });
  child.once('error', failed);
  child.once('exit', code => { if (code !== 0) failed(Error('Explorer 无法启动更新进程')); });
  child.unref();
  const controller = new AbortController();
  try {
    const ready = await Promise.race([
      launchFailure,
      waitForWorkerFile(readyPath(planPath), lockNonce, timeoutMs, value => Number.isInteger(value.pid) && value.pid > 0, controller.signal)
    ]);
    return ready.pid;
  } finally { controller.abort(); }
}

export async function awaitUpdateWorkerGrant(plan, planPath, { timeoutMs = HANDSHAKE_TIMEOUT_MS * 2 } = {}) {
  const paths = maintenancePaths(plan.home);
  if (relative(plan.expectedRoot, paths.root) || (plan.expectedAppRoot && relative(plan.expectedAppRoot, paths.appRoot)) || relative(ownedJob(paths, plan.job), dirname(planPath))) throw Error('更新任务无效');
  const lock = updateLock(paths);
  const readLock = () => JSON.parse(readFileSync(lock, 'utf8'));
  if (!plan.lockNonce || readLock().nonce !== plan.lockNonce) throw Error('更新任务已失效');
  atomicJson(assertPinnedPath(paths, readyPath(planPath)), { nonce: plan.lockNonce, pid: process.pid });
  await waitForWorkerFile(assertPinnedPath(paths, grantPath(planPath)), plan.lockNonce, timeoutMs, value => value.pid === process.pid);
  const owner = readLock();
  if (owner.nonce !== plan.lockNonce || owner.pid !== process.pid) throw Error('更新任务已失效');
}

export async function recoverUpdateJob(plan, planPath) {
  const paths = maintenancePaths(plan.home);
  const job = ownedJob(paths, plan.job);
  if (relative(plan.expectedRoot, paths.root) || (plan.expectedAppRoot && relative(plan.expectedAppRoot, paths.appRoot)) || relative(job, dirname(planPath))) throw Error('更新任务无效');
  const lock = JSON.parse(readFileSync(updateLock(paths), 'utf8'));
  if (lock.nonce !== plan.lockNonce || !isLockedWorkerDead(paths)) return;
  const recovered = await recoverInterruptedInstall(paths);
  if (existsSync(assertPinnedPath(paths, join(paths.data, 'install-recovery.json')))) return;
  const previous = await updateStatus(paths.home);
  if (!['completed', 'rolled-back', 'failed'].includes(previous.status) || recovered) {
    writeState(paths, { status: recovered ? 'rolled-back' : 'failed', version: plan.version, error: '更新进程异常退出' });
  }
  unlock(paths, plan.lockNonce);
  rmSync(assertPinnedPath(paths, job), { recursive: true, force: true });
}

function launchWorker(script,plan,home=homedir()){
  if (process.platform === 'win32') return launchWindowsUpdateWorker(script, plan, home);
  return new Promise((resolve,reject)=>{
    // The worker reads OS candidates itself. Only forward explicitly configured proxies.
    // Disable Node's env proxy handling at startup because it does not accept SOCKS URLs.
    const env={...process.env,ELECTRON_RUN_AS_NODE:'1',NODE_USE_ENV_PROXY:'0'};delete env.NODE_OPTIONS;
    const proxyUrl=resolveEffectiveProxyUrl({home,env});
    if(proxyUrl&&!env.HTTPS_PROXY&&!env.https_proxy){env.HTTPS_PROXY=proxyUrl;env.HTTP_PROXY=proxyUrl;}
    let logFd=null;
    try{
      const paths=maintenancePaths(home);
      mkdirSync(paths.data,{recursive:true});
      const logPath=assertPinnedPath(paths,join(paths.data,'update-worker.log'));
      logFd=openSync(logPath,'w',0o600);
    }catch{}
    const closeLog=()=>{if(logFd!==null){try{closeSync(logFd);}catch{}logFd=null;}};
    const child=spawn(process.execPath,[script,plan],{cwd:tmpdir(),env,windowsHide:true,detached:true,stdio:['ignore','ignore',logFd??'ignore']});
    child.once('error',err=>{closeLog();reject(err);});
    child.once('spawn',()=>{closeLog();child.unref();resolve(child.pid);});
  });
}
let preparing=false;
function ownedJob(paths,job){
  const jobs=assertPinnedPath(paths,join(paths.data,'jobs'));
  let target=resolve(job);
  const logicalData=installationPaths(paths.home).data;
  const relFromLogical=relative(logicalData,target);
  if(relFromLogical&&!relFromLogical.startsWith('..')&&!isAbsolute(relFromLogical)){
    target=join(paths.data,relFromLogical);
  }
  return assertOwnedPath(jobs,target);
}
export async function startUpdate({currentVersion,expectedVersion,channel,home=homedir(),project=projectInfo(),fetcher,launch=launchWorker}={}){
  const state=await updateStatus(home,currentVersion);
  if(preparing||['preparing','downloading','verifying','installing'].includes(state.status)&&Date.now()-state.at<180000)throw Error('更新正在进行');
  const paths=maintenancePaths(home);preparing=true;let job,lockNonce;
  try{
    lockNonce=lockUpdate(paths);
    const release=await checkForUpdates({currentVersion,channel,project,home,fetcher});
    if(release.status==='rate-limited'){
      const err=new Error('检查次数过多，请稍后重试');
      err.code='RATE_LIMITED';
      throw err;
    }
    if(release.status==='available'&&expectedVersion&&release.version!==expectedVersion){
      const err=new Error('版本信息已变化，请重新检查');
      err.code='VERSION_CHANGED';
      err.latestRelease=release;
      throw err;
    }
    if(release.status==='current'&&expectedVersion){
      const err=new Error('当前已是最新版本');
      err.code='VERSION_CHANGED';
      err.latestRelease=release;
      throw err;
    }
    if(release.status!=='available'||release.version!==expectedVersion)throw Error('版本信息已变化，请重新检查');
    if(!release.canInstall)throw Error('此版本未提供可校验的安装包');
    job=ownedJob(paths,join(paths.data,'jobs',randomUUID()));mkdirSync(join(job,'bootstrap','scripts'),{recursive:true});mkdirSync(join(job,'bootstrap','lib'),{recursive:true});
    const root=dirname(dirname(fileURLToPath(import.meta.url)));
    for(const file of ['package.json','project.json','scripts/update-worker.mjs',...['atomic-fs','package','lifecycle','settings','custom-css-themes','native-motion','prompt-enhance-hotkey','pricing','launcher','relaunch-worker','wsl','proxy','proxy-detect','runtime-control','paths','updates','update-manager','zh-tw','safety-monitor','locales/index','locales/safety-monitor','locales/model-routing','locales/webdav','locales/wave3','locales/wave4','locales/fr','locales/ja','locales/ko','locales/de','locales/es','locales/ru','locales/vi','locales/pt-BR','locales/tr','locales/th'].map(name=>'lib/'+name+'.mjs')])cpSync(join(root,file),join(job,'bootstrap',file));
    const plan={format:1,home:paths.home,expectedRoot:paths.root,expectedAppRoot:paths.appRoot,version:release.version,asset:release.asset,job,lockNonce};atomicJson(join(job,'plan.json'),plan);
    const planPath = join(job, 'plan.json');
    writeState(paths,{status:'preparing',version:release.version});
    const pid=await launch(join(job,'bootstrap','scripts','update-worker.mjs'),planPath,home);
    const lock=updateLock(paths);
    if(existsSync(lock)&&JSON.parse(readFileSync(lock,'utf8')).nonce===lockNonce) {
      if (process.platform === 'win32') {
        const ready = JSON.parse(readFileSync(assertPinnedPath(paths, readyPath(planPath)), 'utf8'));
        if (ready.nonce !== lockNonce || ready.pid !== pid) throw Error('更新进程启动确认无效');
      }
      atomicJson(lock,{pid,nonce:lockNonce});
      if (process.platform === 'win32') atomicJson(assertPinnedPath(paths, grantPath(planPath)), { pid, nonce: lockNonce });
    } else if (process.platform === 'win32') throw Error('更新任务已失效');
    return{status:'preparing',version:release.version};
  }catch(error){
    unlock(paths,lockNonce);
    if(job){
      try{const safeJob=ownedJob(paths,job);if(existsSync(safeJob))rmSync(safeJob,{recursive:true,force:true});}catch{}
      try{writeState(paths,{status:'failed',error:String(error?.message||'').slice(0,240)});}catch{}
    }
    throw error;
  }
  finally{preparing=false;}
}

async function download(url,fetcher,maxSize){
  const value=new URL(url);if(value.protocol!=='https:'||value.hostname!=='github.com'||value.username||value.password)throw Error('更新下载地址无效');
  let lastError;
  for(let attempt=0;attempt<2;attempt++){
    try{
      const response=await fetcher(url,{signal:AbortSignal.timeout(90000),timeoutMs:90000,redirect:'follow'});if(!response.ok)throw Error(`下载安装包失败 (HTTP ${response.status})`);
      if(response.url){const final=new URL(response.url);if(final.protocol!=='https:'||final.hostname!=='github.com'&&!final.hostname.endsWith('.githubusercontent.com'))throw Error('更新下载跳转地址无效');}
      const chunks=[];let size=0;
      for await(const chunk of response.body){size+=chunk.length;if(size>maxSize)throw Error('安装包超过大小限制');chunks.push(Buffer.from(chunk));}
      return Buffer.concat(chunks);
    }catch(error){
      lastError=error;
      if(attempt===0&&!/地址无效|超过大小限制|HTTP 4\d\d/.test(error?.message||'')){await new Promise(r=>setTimeout(r,800));continue;}
      throw error;
    }
  }
  throw lastError;
}
function verifyInstalledRuntime({paths,version}){
  const verifyRenderer=process.platform==='win32'?()=>verifyRendererReadiness(paths,version):undefined;
  return waitForRuntime(join(paths.data,'runtime'),version,{verifyRenderer});
}

export async function runUpdateJob(plan,{fetcher,verify=verifyInstalledRuntime}={}){
  const {home,expectedRoot,expectedAppRoot,version,asset,job}=plan||{};
  if(plan?.format!==1||typeof home!=='string'||!isAbsolute(home)||!isPackageVersion(version)||!asset?.name||!job)throw Error('更新任务无效');
  const paths=maintenancePaths(home);
  if((expectedRoot&&relative(expectedRoot,paths.root))||(expectedAppRoot&&relative(expectedAppRoot,paths.appRoot)))throw Error('.gemini 目录已更改，请重新检查更新');
  ownedJob(paths,job);
  const doFetch=fetcher||createUpdateFetcher({home});
  try{
    writeState(paths,{status:'downloading',version});
    let expected=asset.sha256;
    if(!expected&&asset.checksumUrl){const content=(await download(asset.checksumUrl,doFetch,4096)).toString('utf8').trim();const match=content.match(/^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i);if(match?.[2]!==asset.name)throw Error('校验文件无效');expected=match[1].toLowerCase();}
    if(!/^[a-f0-9]{64}$/.test(expected||''))throw Error('安装包缺少校验信息');
    const bytes=await download(asset.url,doFetch,16*1024*1024);writeState(paths,{status:'verifying',version});
    if(sha256(bytes)!==expected)throw Error('安装包校验失败');const bundle=decodePackage(bytes,version,{crossVersion:true});
    writeState(paths,{status:'installing',version});
    const result=await installPlugin({home,expectedRoot:paths.root,bundle,crossVersion:true,verify,recoverOnInterrupt:true});
    writeState(paths,{status:'completed',version});return result;
  }catch(error){try{writeState(paths,{status:error.rolledBack?'rolled-back':'failed',version,error:String(error?.message||'').slice(0,240)});}catch{}throw error;}
  finally{
    if (!existsSync(assertPinnedPath(paths, join(paths.data, 'install-recovery.json')))) {
      unlock(paths,plan.lockNonce);
      const safeJob=ownedJob(paths,job);
      if(existsSync(safeJob))rmSync(safeJob,{recursive:true,force:true});
    }
  }
}
