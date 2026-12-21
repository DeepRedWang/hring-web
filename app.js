import {Collector, pickDevice, deviceProblem, browserGuide, authorizedRing, onApple} from './bluetooth.js'
import {estimateOxygen,pairedCount,MIN_PAIRS} from './oximetry.js'
import {Scope} from './chart.js'
import {Archive} from './store.js'
import {estimatePulse, UPDATE_MS} from './pulse.js'

const $ = id => document.getElementById(id)
// Keep the same bookmark for returning users, including older shared links.
if (window.location?.search) {
  try { window.history.replaceState(null,'',window.location.pathname+window.location.hash) } catch (_) {}
}
function preference(key,value) {
  try {
    if (value===undefined) return localStorage.getItem('hring.'+key)
    if (value===null) localStorage.removeItem('hring.'+key)
    else localStorage.setItem('hring.'+key,value)
  } catch (_) {}
}
$('autoConnect').checked=preference('auto')!=='off'
function put(id, value) {
  const el = $(id)
  const text = String(value)
  if (el.textContent!==text) el.textContent=text
}
const on = (id,fn) => $(id).addEventListener('click',fn)
const pad = (v,n=2) => String(v).padStart(n,'0')
const clock = (at,ms=false) => {
  const d = new Date(at)
  return [d.getHours(),d.getMinutes(),d.getSeconds()].map(n=>pad(n)).join(':')+
         (ms?'.'+pad(d.getMilliseconds(),3):'')
}
function duration(ms) {
  const seconds = Math.max(0,Math.floor(ms/1000))
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>pad(n)).join(':')
}
function notice(message) {
  $('notice').hidden = !message
  put('notice',message || '')
}
function show(dialog) {
  const d = $(dialog)
  if (d.showModal) d.showModal()
  else d.setAttribute('open','')
}
function close(dialog) {
  const d = $(dialog)
  if (d.close) d.close()
  else d.removeAttribute('open')
}
document.querySelectorAll('dialog').forEach(d=>{
  d.querySelector('.close').onclick=()=>close(d.id)
  d.addEventListener('click',e=>{
    if (e.target!==d) return
    const r=d.getBoundingClientRect()
    if (e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) close(d.id)
  })
})

const scope = new Scope()
scope.mask=preference('waveMask')==='5'?5:7
scope.motion=preference('motion')!=='off'
$('motion').checked=scope.motion
const viewport=$('viewport')
let touch,swipedAt=0
viewport.addEventListener('scroll',()=>{scope.lastScroll=Date.now()},{passive:true})
viewport.addEventListener('touchstart',e=>{
  touch=e.touches.length===1?e.touches[0]:null
  swipedAt=0
},{passive:true})
viewport.addEventListener('touchmove',e=>{
  if (!touch || e.touches.length!==1) {touch=null;return}
  const dx=e.touches[0].clientX-touch.clientX, dy=e.touches[0].clientY-touch.clientY
  if (Math.abs(dx)+Math.abs(dy)>10) swipedAt=Date.now()
  // Keep vertical pulls at the outer boundaries inside the page. Preserve
  // regular scrolling, zoom gestures and the dialogs' own scrolling.
  if (e.cancelable && Math.abs(dy)>Math.abs(dx) &&
      ((dy>0 && viewport.scrollTop<=0) ||
       (dy<0 && viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop<=1))) e.preventDefault()
},{passive:false})
function fromSwipe(e) {return e?.detail>0 && Date.now()-swipedAt<500}

const activeKey='hring.active'
const releaseKey='hring.releaseTime'
let leaving=false, interrupted=false
let restoreAfter=0
// This tab's marker contains no device identifier or sensor readings.
try {
  interrupted=sessionStorage.getItem(activeKey)==='1'
  const released=Number(sessionStorage.getItem(releaseKey))
  if (interrupted && released>0 && released<=Date.now()) restoreAfter=released+1500
  sessionStorage.removeItem(releaseKey)
  sessionStorage.removeItem(activeKey)
} catch (_) {}
function markActive(active) {
  try {
    if (active) sessionStorage.setItem(activeKey,'1')
    else sessionStorage.removeItem(activeKey)
  } catch (_) {}
}
let mode = 'idle', device=null, batteryAt=0, currentLock=null, waking=false, savedError=''
let lastFailure='', firstAt=0, lastAt=0, connection=0, archiveReady=false
let pendingChoice=null, autoPending=true
let lookupTimer, lookupCount=0, lookupReason='未检查', lookupToken=0
let recoveryPending=false
let confirmSession=null
let sums = {}
let pulseTimer, pulseAt=0, pulseCheck=0
let oxygenEstimate=null
function showOxygen(value,hint) {
  put('oxygen',value)
  put('o2live',value)
  put('measured',hint)
}
function clearOxygen(hint) {
  oxygenEstimate=null
  showOxygen('—',scope.mask===5?'双色没有红光，请切换至三色':hint)
}
function updateOxygen(at) {
  const trace=scope.traces.ppg
  if (scope.mask!==7 || trace.tag!==7) {
    clearOxygen('等待红光和红外数据')
    return
  }
  const count=pairedCount(trace)
  if (count<MIN_PAIRS) {
    clearOxygen('已收 '+count+' / '+MIN_PAIRS+' 组连续红光和红外')
    return
  }
  if (oxygenEstimate && at-oxygenEstimate.at<UPDATE_MS) return
  const result=oxygenEstimate=estimateOxygen(trace,at)
  if (result.percent==null) {showOxygen('—',result.reason+' · '+clock(at));return}
  showOxygen(result.percent,clock(at)+' · '+result.n+' 组 · R '+result.ratio.toFixed(3))
  if (archive.file) append(result,at)
}
function stopPulse() {
  clearOxygen('等待三色波形')
  clearInterval(pulseTimer)
  pulseTimer=null
  pulseAt=0
  pulseCheck=0
  put('pulseLabel','心率估算')
  put('bpm','—')
}
function updatePulse() {
  pulseCheck=Date.now()
  const result=estimatePulse(scope.traces.ppg,pulseCheck)
  put('bpm',result?result.bpm:'—')
  put('pulseLabel',result?'心率估算':'信号不足')
  pulseAt=result?.at || 0
  if (result && archive.file) append(result,result.at)
}
function resetStats() {
  sums={ppg:0,acc:0,jumps:[0,0],gaps:[0,0],previous:[null,null],hidden:0,pause:0,firstIssue:'',events:[],drops:0,restored:0}
  sums.wearWaits=0
  sums.opticalError=0
  sums.accPending=false
  sums.accStage='尚未启动'
  sums.beforeFirst=0
  sums.setupRetries=0
  sums.releases=0
  sums.stage='尚未连接'
  sums.failureStep=''
  sums.failureCause=''
  sums.timeline=[]
  recoveryPending=false
  firstAt=lastAt=0
  connection=0
}
resetStats()
function logLink(reason) {
  sums.events.unshift(clock(Date.now())+' · '+reason)
  if (sums.events.length>12) sums.events.pop()
}
// Copy only stage names, local times and counters. Never include device IDs,
// sensor values, browser error strings or the raw Bluetooth traffic.
function setupEvent(text) {
  sums.timeline.unshift(clock(Date.now())+' · '+text)
  sums.timeline.length=Math.min(12,sums.timeline.length)
}
function connectionReport() {
  return ['R99 · '+environment().platform+' · '+(scope.mask===7?'三色':'双色')+(scope.motion?' + 三轴':''),
    '授权查找 · '+lookupReason+' · '+lookupCount+' 次',
    '三轴状态 · '+(scope.motion?sums.accStage:'关闭'),
    '连接尝试 '+connection+' 次，首包前失败 '+sums.beforeFirst+' 次',
    '浏览器报告断开 '+sums.drops+' 次，网页主动重连 '+sums.releases+' 次，原连接重试 '+sums.setupRetries+' 次',
    '当前进度 · '+sums.stage,
    sums.failureStep?'最近启动异常 · '+sums.failureStep+' · '+sums.failureCause:'',
    ...sums.timeline].filter(Boolean).join('\n')
}
function incident(reason) {
  if (sums.firstIssue) return
  const now=Date.now()
  const scroll=scope.lastScroll && scope.lastScroll>=firstAt && firstAt ?
    ' · 距滚动 '+((now-scope.lastScroll)/1000).toFixed(1)+' 秒':''
  sums.firstIssue=clock(now)+' · '+reason+scroll
}

function environment() {
  return browserGuide(navigator,window.isSecureContext,document.permissionsPolicy)
}
async function refreshHelp() {
  const guide=environment()
  $('allDevices').disabled=$('byName').disabled=!!guide.issue || mode!=='idle'
  put('platformTitle',guide.platform+' · '+guide.browser)
  put('platformInfo',guide.issue || guide.permission)
  put('bluetoothCheck',guide.issue?'未检测到可用接口':'已检测到网页蓝牙接口')
  if (!guide.issue && typeof navigator.bluetooth.getAvailability==='function') {
    try {
      if (!await navigator.bluetooth.getAvailability())
        put('bluetoothCheck','当前蓝牙可能不可用，请检查系统权限和蓝牙开关。')
    } catch (_) {}
  }
}
function status(title,detail) {
  put('status',title)
  put('detail',detail)
  $('status').className='badge'+(['已连接','采集中','测量中'].includes(title)?' good':mode==='idle'?'':' pending')
  if (title==='等待重连' || title==='重连暂停') {
    stopPulse()
    archive.flush()
  }
  if (title==='停止中') {stopPulse();$('connect').disabled=true}
}
function controls(next) {
  mode=next
  const idle=mode==='idle', choosing=mode==='choose'||mode==='restore'
  $('connect').disabled=false
  $('connect').classList.toggle('stop',!idle&&!choosing)
  $('connectIcon').setAttribute('href',idle||choosing?'#bt':'#stop')
  put('connectText', idle?(environment().issue?'如何连接':device?'开始采集':'连接戒指'):choosing?'取消':'停止采集')
  for (const id of ['selectAgain','allDevices','byName']) $(id).disabled=!idle
  renderStats()
}
function plotLabel() {
  put('plotTitle',scope.preview?'示例波形':mode==='stream'?'实时波形':'最近波形')
}
function saving() {
  put('saving',savedError || (!$('save').checked?'仅显示数据，未开启本机保存':
    archive.file?'正在保存 · 当前分段 '+duration(archive.file.last-archive.file.at):
    '原始数据每 10 分钟分为一份 CSV'))
  $('saving').classList.toggle('bad',!!savedError)
}
const archive=new Archive(error=>{
  if (error) {
    savedError=error
    $('save').checked=false
    $('save').disabled=true
  }
  saving()
})
archive.open().then(()=>{archiveReady=true}).catch(()=>archive.fail())
function append(wave, at) {
  if (!$('save').checked) return
  if (!archiveReady) {
    archive.fail()
    return
  }
  archive.append(wave,at,connection)
}
async function wake() {
  const needed = () => $('awake').checked && mode==='stream' && !document.hidden
  if (!needed()) {
    try { await currentLock?.release() } catch (_) {}
    currentLock=null
    return
  }
  if (currentLock || waking) return
  waking=true
  try {
    const lock = await navigator.wakeLock.request('screen')
    if (!needed()) { await lock.release(); return }
    currentLock=lock
    lock.addEventListener('release',()=>{ if(currentLock===lock)currentLock=null })
  } catch (_) {
    $('awake').checked=false
    notice('浏览器未允许屏幕常亮，请让网页保持在前台。')
  } finally {waking=false}
}
function battery(v, at=0) {
  put('power',v==null?'—%':v+'%')
  batteryAt=at
  $('batteryBox').title=at?'电量更新于 '+clock(at):'戒指电量'
}
const collector = new Collector({
  attempt(retries,cautious) {
    $('retryBar').hidden=true
    $('selectAgain').disabled=true
    stopPulse()
    connection=retries+1
    sums.stage='建立蓝牙连接'
    setupEvent('第 '+connection+' 次连接'+(cautious&&scope.motion?'，先采光学':''))
    sums.previous=[null,null]
    sums.accPending=false
    sums.accStage='等待连接'
    renderOptions()
    battery(null)
    if(mode==='stream') scope.reset()
    plotLabel()
  },
  state:status,
  stage(step) {sums.stage=step},
  grant(reason) {
    lookupReason=reason
    lookupCount++
    setupEvent('重连查找 · '+reason)
  },
  setupRetry(step) {
    sums.setupRetries++
    setupEvent(step+' · 原连接重试')
    logLink(step+'，原连接重试')
  },
  firstPacket(ms,kind) {
    sums.stage=(kind==='ppg'?'光学':'三轴')+'首包 '+(ms/1000).toFixed(1)+' 秒'
    setupEvent(sums.stage)
  },
  switched() {
    archive.finish()
    stopPulse()
    sums.previous=[null,null]
    sums.accPending=false
    sums.accStage='等待通道配置'
    renderOptions()
    scope.reset()
    opticsHint()
    plotLabel()
  },
  battery,
  paused(ms) { sums.pause=Math.max(sums.pause,ms) },
  incident(reason) {incident(reason);logLink(reason+'，尝试保持原连接')},
  recovered() {logLink('原连接恢复收包')},
  restarting() {logLink('设备状态应答正常，在原连接上重启采集')},
  ringRestart(message) {
    logLink(message)
    setupEvent(message)
  },
  motionStep(text) {
    sums.accStage=text
    setupEvent(text)
    if (sums.accPending) opticsHint()
  },
  motionRate(hz,reason,early) {
    sums.accPending=hz!==100
    sums.accIdleRate=hz===12.5
    sums.accStage=sums.accPending?reason+(early?'，光学稳定后重试':'，等待重试'):'已回读 100 Hz，正在开启三轴'
    logLink(sums.accStage)
    setupEvent(sums.accStage)
    renderOptions()
  },
  sensorWait(code) {
    stopPulse()
    if (code===1) sums.wearWaits++
    else sums.opticalError++
    if (sums.waitingForSensor!==code)
      logLink(code===1?'戒指未检测到佩戴，保留蓝牙连接':'戒指报告光学传感器异常，保留连接等待重试')
    sums.waitingForSensor=code
  },
  verified(current) {
    device=current
    sums.accStage='等待采样率核对'
    if (current.id && $('autoConnect').checked) preference('device',current.id)
  },
  problem(message,early,dropped,info) {
    if (dropped) sums.drops++
    if (info?.released) sums.releases++
    if (info?.beforeFirst) {
      sums.beforeFirst++
      sums.failureStep=info.step
      sums.failureCause=info.cause+' · '+(info.elapsed/1000).toFixed(1)+' 秒'
      sums.stage='首包前失败'
      setupEvent(sums.failureStep+' · '+sums.failureCause)
    } else if (info) setupEvent('已出波形 · '+info.cause)
    logLink(message)
    if (mode==='stream') recoveryPending=true
    incident(message)
    lastFailure=clock(Date.now())+' · '+message
  },
  retryWait(current) {
    device=current
    $('selectAgain').disabled=false
    put('freshDevice',collector.offerSearch?'重新搜索 R99':'立即重试')
    if (!collector.retryAt && !collector.backgrounded) setupEvent('连续连接失败，已暂停定时重试')
    $('retryBar').hidden=false
    showRetryTime()
  },
  retrying(source) {
    const reason=({nearby:'收到原戒指广播',button:'手动提前重试',visible:'页面回到前台',available:'蓝牙恢复可用'})[source]
    if (reason) setupEvent(reason+'，重连原戒指')
  },
  sample(wave,at) {
    if (wave.kind==='acc' && sums.accStage!=='已收到三轴数据') {
      sums.accStage='已收到三轴数据'
      setupEvent(sums.accStage)
    }
    if (wave.kind==='ppg' && !sums.previous[0] && !sums.previous[1] && scope.motion && !sums.accPending)
      sums.accStage=scope.mask===7?'等待三色光学连续出数 10 秒':'等待开启三轴'
    if (wave.kind==='ppg' && sums.waitingForSensor) {
      logLink('已重新收到光学波形')
      sums.waitingForSensor=0
    }
    if (recoveryPending) {
      recoveryPending=false
      sums.restored++
      logLink('重新连接后已收到波形')
    }
    const i=wave.kind==='ppg'?0:1
    if (!firstAt) firstAt=at
    lastAt=at
    const before=scope.traces[wave.kind].jumps
    const oldTag=scope.traces.ppg.tag
    scope.push(wave,at)
    if (oldTag!==scope.traces.ppg.tag) opticsHint()
    if (wave.kind==='ppg' && !pulseTimer) pulseTimer=setInterval(updatePulse,UPDATE_MS)
    sums[wave.kind]+=wave.rows.length
    sums.jumps[i]+=scope.traces[wave.kind].jumps-before
    if (sums.previous[i]!=null) sums.gaps[i]=Math.max(sums.gaps[i],at-sums.previous[i])
    sums.previous[i]=at
    append(wave,at)
    if (wave.kind==='ppg') updateOxygen(at)
  },
  end(message) {
    if (!leaving) markActive(false)
    stopPulse()
    sums.accPending=false
    renderOptions()
    $('retryBar').hidden=true
    // A normal stop releases GATT but preserves the selected device handle.
    const clean = message.startsWith('已断开') || message.startsWith('已暂停')
    if (!clean) device=null
    archive.finish().then(saving)
    controls('idle')
    status(clean?'已断开':'未连接',message)
    if (!clean) {lastFailure=message;notice(message)}
    plotLabel()
    wake()
  }
})
function showRetryTime() {
  if (!collector.retry || $('retryBar').hidden) return
  if (!collector.retryAt) {
    put('retryText',collector.backgrounded?'返回前台后重连':
      '连续 '+collector.startupFailures+' 次未收到数据，请靠近戒指再试。')
    return
  }
  const seconds=Math.max(1,Math.ceil((collector.retryAt-Date.now())/1000))
  const name=device?.name?.trim() || '原戒指'
  put('retryText',name+' · '+seconds+' 秒后自动重连'+(collector.offerSearch?'，也可重新搜索':''))
}
function finishChoice() {
  clearTimeout(pendingChoice?.hint)
  clearTimeout(pendingChoice?.timeout)
  pendingChoice=null
}
function cancelChoice(message='已取消，可重新连接') {
  stopLookup()
  finishChoice()
  $('retryBar').hidden=true
  controls('idle')
  status('未连接',message)
  notice()
}
function stopLookup() {
  clearTimeout(lookupTimer)
  autoPending=false
  lookupToken++
}
async function restore() {
  if (!autoPending || document.hidden || (mode!=='idle' && mode!=='restore')) return
  clearTimeout(lookupTimer)
  autoPending=false
  if (environment().issue || !$('autoConnect').checked || leaving) {
    if (mode==='restore') cancelChoice(environment().issue || '已暂停查找')
    return
  }
  const token=++lookupToken, id=preference('device') || ''
  if (id) {
    pendingChoice={}
    controls('restore')
  }
  // On a reload, pagehide just released this tab's native GATT connection.
  // Wait briefly before retrieving the handle so we don't race that release.
  if (id && Date.now()<restoreAfter) {
    status('自动查找','正在恢复上次连接，无需重新选择')
    autoPending=true
    lookupTimer=setTimeout(restore,restoreAfter-Date.now())
    return
  }
  lookupCount++
  status('自动查找','正在查找已授权的戒指')
  const known=await authorizedRing(navigator,id,reason=>{
    if (lookupToken===token) lookupReason=reason
  },lookupCount===1?1600:4500)
  if (lookupToken!==token) return
  if (document.hidden || leaving) {autoPending=true;return}
  if (!known) {
    const retry=typeof navigator.bluetooth.getDevices==='function' &&
      (id || lookupCount<3) && lookupReason!=='有多枚已授权的 R99'
    if (retry) {
      if (id && lookupCount>=3) {
        put('retryText','无法取回原授权，请重新选择自己的 R99。')
        put('freshDevice','重新授权')
        $('retryBar').hidden=false
        if (onApple(navigator)) {
          autoPending=true
          status('查找暂停',lookupReason)
          return
        }
      }
      const seconds=[2,5,10,15][Math.min(3,lookupCount-1)]
      autoPending=true
      lookupTimer=setTimeout(restore,seconds*1000)
      status('自动查找',lookupReason+'，'+seconds+' 秒后再查'+(id?'':'，也可点「连接戒指」'))
    } else {
      if (id) {finishChoice();controls('idle')}
      status('未连接',lookupReason+'，请点「连接戒指」')
    }
    return
  }
  if (id) {finishChoice();controls('idle')}
  device=known
  put('deviceName',device.name?.trim() || 'R99 戒指')
  begin(false,false,true)
}
async function begin(all=onApple(navigator), repick=false, restored=false) {
  if (mode!=='idle') return
  stopLookup()
  $('retryBar').hidden=true
  const {issue,permission}=environment()
  if (issue) {notice(issue);refreshHelp();show('helpDialog');return}
  notice()
  if (!device || repick) {
    const choice=pendingChoice={}
    try {
      // Invoke the native picker directly in the tap, before changing the button.
      const request=pickDevice(navigator.bluetooth,all)
      controls('choose')
      status('选择中','请在蓝牙列表中选择自己的 R99')
      choice.hint=setTimeout(()=>{
        if (pendingChoice===choice) status('等待选择','没看到列表？可点「取消」再试')
      },4000)
      choice.timeout=setTimeout(()=>{
        if (pendingChoice!==choice) return
        cancelChoice('浏览器没有返回设备，请重新连接')
        lastFailure='选择设备超时，尚未建立蓝牙连接'
        notice('若列表未弹出，请确认蓝牙权限，退出并重开浏览器，或在「连接帮助」切换搜索范围。')
      },30000)
      const chosen=await request
      if (pendingChoice!==choice) return
      const problem=deviceProblem(chosen)
      if (problem) throw Error(problem)
      put('deviceName',chosen.name?.trim() || 'R99 戒指')
      device=chosen
      finishChoice()
    } catch (error) {
      if (pendingChoice!==choice) return
      finishChoice()
      const cancelled=error?.name==='NotFoundError' || error?.name==='AbortError'
      const message=cancelled?'未选择设备，可在「连接帮助」切换搜索范围':
        error?.name==='NotAllowedError'||error?.name==='SecurityError'?permission:
        error?.message || (typeof error==='string'?error:'选择设备失败')
      controls('idle')
      status('未连接',message)
      if (!cancelled) notice(message)
      return
    }
  }
  resetStats()
  if (restored) setupEvent('已自动取回授权，无需选择设备')
  lastFailure=''
  controls('stream')
  markActive(true)
  wake()
  await collector.start(device,scope.mask,scope.motion)
}
on('connect',e=>{
  if (fromSwipe(e)) return
  if (mode==='idle') begin()
  else if (pendingChoice) cancelChoice()
  else collector.stop()
})
on('help',()=>{refreshHelp();show('helpDialog')})
on('allDevices',()=>{close('helpDialog');begin(true,true)})
on('byName',()=>{close('helpDialog');begin(false,true)})
function searchAgain() {
  // stop() is synchronous in the retry state. Request the picker on the
  // same tap, before any promise can lose the browser's user activation.
  if (collector.retry) collector.stop()
  if (mode!=='idle') return
  device=null
  begin(false,true)
}
on('selectAgain',()=>{close('statsDialog');searchAgain()})
on('freshDevice',e=>{
  if (fromSwipe(e)) return
  if (collector.retry) {
    if (collector.offerSearch) searchAgain()
    else collector.retryNow()
    return
  }
  // Only the explicit reauthorization action may launch the system chooser.
  if (mode!=='restore' || lookupCount<3) return
  cancelChoice()
  device=null
  begin(false,true)
})
on('copy',async()=>{
  const url=location.origin+location.pathname
  try {
    await navigator.clipboard.writeText(url)
    put('copy','已复制本页地址')
    setTimeout(()=>put('copy','复制本页地址'),2500)
  } catch (_) {
    $('url').hidden=false
    $('url').value=url
    $('url').select()
  }
})
function opticsHint() {
  if (scope.motion && sums.accPending) {
    put('opticsHint',sums.accStage+'。光学继续采集，三轴仍以 100 Hz 为目标。')
    return
  }
  const wanted=scope.mask===7?'三色':'双色'
  const received=scope.traces.ppg.tag
  const changing=mode==='stream' && received && received!==scope.mask
  put('opticsHint',changing?'已选'+wanted+'，等待戒指切换。':
    scope.mask===5?'绿光和红外。血氧估算需要红光，请切到三色。':
    scope.motion?'绿光、红外和红光连续出数 10 秒后开启三轴。频繁停包时可关闭三轴。':'仅采绿光、红外和红光，保留心率和血氧估算。')
}
function renderOptions() {
  put('accUnit',scope.motion && !sums.accPending?'Hz':'')
  for (const [name,val] of Object.entries({filtered:scope.filtered,raw:!scope.filtered,three:scope.mask===7,two:scope.mask===5}))
    $(name).setAttribute('aria-pressed',String(val))
  opticsHint()
  scope.dirty=true
}
for (const id of ['filtered','raw','three','two']) on(id,()=>{
  if (id==='raw'||id==='filtered') scope.filtered=id==='filtered'
  else {
    scope.mask=id==='three'?7:5
    preference('waveMask',String(scope.mask))
    collector.setMask(scope.mask)
    clearOxygen('等待三色波形')
  }
  renderOptions()
})
$('motion').onchange=()=>{
  scope.motion=$('motion').checked
  preference('motion',scope.motion?'on':'off')
  collector.setMotion(scope.motion)
  renderOptions()
  renderStats()
}
$('smooth').onchange=()=>{scope.smooth=$('smooth').checked;scope.dirty=true}
$('autoConnect').onchange=()=>{
  const enabled=$('autoConnect').checked
  preference('auto',enabled?'on':'off')
  if (!enabled) {
    const waiting=autoPending || mode==='restore'
    stopLookup()
    if (waiting) cancelChoice('已关闭自动连接')
    preference('device',null)
  } else if (device?.id && batteryAt) preference('device',device.id)
  else if (mode==='idle' && !device) {autoPending=true;lookupCount=0;restore()}
}
$('save').onchange=()=>{
  if (!$('save').checked) archive.finish()
  saving()
}
$('awake').onchange=()=>{
  if ($('awake').checked && !navigator.wakeLock?.request) {
    $('awake').checked=false
    notice('当前浏览器未提供网页常亮功能，请在 Bluefy 中保持前台并检查自动锁屏设置。')
  } else wake()
}
function zoom() {
  const active=document.body.classList.toggle('zoom')
  $('expandIcon').setAttribute('href',active?'#cross':'#expand')
  $('expandPlot').setAttribute('aria-label',active?'退出放大':'放大波形')
  $('expandPlot').title=active?'退出放大':'放大波形'
  scope.resize()
}
on('expandPlot',zoom)
document.addEventListener('keydown',e=>{if(e.key==='Escape' && document.body.classList.contains('zoom')) zoom()})
function pauseConnection() {
  if (!collector.backgrounded && mode==='stream') {
    sums.hidden++
    setupEvent('切到后台，暂停定时重连')
  }
  collector.background()
  archive.flush()
}
function resumeConnection(source) {
  if (leaving || document.hidden) return
  if (collector.backgrounded && mode==='stream') setupEvent('返回前台，检查当前连接')
  collector.foreground(source)
  if (autoPending) restore()
}
document.addEventListener('visibilitychange',()=>{
  if (document.hidden) pauseConnection()
  else {resumeConnection('visible');scope.resize();renderStats()}
  wake()
})
document.addEventListener('freeze',pauseConnection)
document.addEventListener('resume',()=>{if (collector.backgrounded) resumeConnection('visible')})
window.addEventListener('focus',()=>{if (collector.backgrounded) resumeConnection('visible')})
try {
  navigator.bluetooth?.addEventListener?.('availabilitychanged',event=>{
    if (event.value===true) resumeConnection('available')
  })
} catch (_) { /* Some mobile bridges only implement device events. */ }
window.addEventListener('pageshow',e=>{if(e.persisted) resumeConnection('visible')})
window.addEventListener('pagehide',e=>{
  if (e.persisted) {pauseConnection();return}
  archive.flush()
  if(!e.persisted) {
    if (mode==='stream' && collector.active) {
      try {sessionStorage.setItem(releaseKey,String(Date.now()))} catch (_) {}
    }
    leaving=true
    stopLookup()
    finishChoice()
    collector.leavePage()
  }
})
function renderStats() {
  showRetryTime()
  const now=Date.now()
  if (oxygenEstimate && now-scope.traces.ppg.end>1100) clearOxygen('等待连续数据')
  if (pulseAt && now-scope.traces.ppg.end>2000) {pulseAt=0;put('bpm','—')}
  put('ppg',mode==='stream'?scope.traces.ppg.rate(now):'—')
  put('acc',!scope.motion?'关':sums.accPending?'待机':mode==='stream'?scope.traces.acc.rate(now):'—')
  put('elapsed',duration(lastAt-firstAt))
  put('arrival',lastAt?'最后收包 '+clock(lastAt,true):scope.preview?'示例仅供预览，未接收数据':'等待真实数据')
  if (!$('statsDialog').hasAttribute('open')) return
  $('motionRecovery').hidden=!collector.canRestartRing()
  if (confirmSession && (collector.active!==confirmSession || $('motionRecovery').hidden)) clearRebootConfirmation()
  const entries = {
    '本次连接进度':sums.stage,
    '最近启动失败步骤':sums.failureStep || '无',
    '当时的连接状态':sums.failureCause || '—',
    '首包前失败':sums.beforeFirst+' 次',
    '原连接重试':sums.setupRetries+' 次',
    '网页主动重连':sums.releases+' 次',
    '浏览器报告蓝牙断开':sums.drops+' 次',
    '采集时长':duration(lastAt-firstAt),
    '授权查找':lookupReason+' · '+lookupCount+' 次',
    '光学实收通道':({5:'绿光、红外',7:'绿光、红外、红光'})[scope.traces.ppg.tag] || '等待数据',
    '血氧估算周期':'4 秒 · 网页估算',
    '红光 / 红外 DC':oxygenEstimate?.redDC?[oxygenEstimate.redDC,oxygenEstimate.irDC].map(x=>x.toFixed(0)).join(' / '):'—',
    '红光 / 红外 AC 有效值':oxygenEstimate?.redAC!=null?[oxygenEstimate.redAC,oxygenEstimate.irAC].map(x=>x.toFixed(1)).join(' / '):'—',
    '归一化振幅比 R':oxygenEstimate?.ratio?.toFixed(4) || '—',
    '两路相关系数':oxygenEstimate?.correlation?.toFixed(3) || '—',
    '心率估算周期':'4 秒 · 绿光 PPG',
    '最近计算时间':pulseCheck?clock(pulseCheck):'—',
    '最近有效心率':pulseAt?clock(pulseAt):'—',
    '光学 / 三轴样本组':sums.ppg+' / '+sums.acc,
    '光学 / 三轴跳号':sums.jumps.join(' / '),
    '光学最大间隔':sums.gaps[0]?sums.gaps[0]+' ms':'—',
    '三轴最大间隔':sums.gaps[1]?sums.gaps[1]+' ms':'—',
    '已尝试重连':Math.max(0,connection-1)+' 次',
    '未检测到佩戴 / 光学异常':sums.wearWaits+' / '+sums.opticalError+' 次',
    '三轴采样设置':!scope.motion?'关闭':sums.accPending&&sums.accIdleRate?'回读 12.5 Hz':'目标 100 Hz',
    '三轴接收状态':scope.motion?sums.accStage:'关闭',
    '重连后恢复收包':sums.restored+' 次',
    '采集中切到后台':sums.hidden+' 次',
    '网页计时延迟超过 1 秒':sums.pause?'最长 '+(sums.pause/1000).toFixed(1)+' 秒':'未记录',
    '采集时页面重载':interrupted?'检测到未结束的采集':'未记录',
    '电量查询时间':batteryAt?clock(batteryAt):'—'
  }
  const dl=$('stats')
  Object.entries(entries).forEach(([key,value],i)=>{
    if (!dl.children[i]) {
      const row=document.createElement('div')
      const dt=document.createElement('dt')
      dt.textContent=key
      row.append(dt,document.createElement('dd'))
      dl.append(row)
    }
    dl.children[i].lastChild.textContent=value
  })
  put('lastError',[sums.firstIssue?'首次异常 · '+sums.firstIssue:'',
    lastFailure?'最近提示 · '+lastFailure:'',
    sums.events.length?'\n最近连接事件\n'+sums.events.join('\n'):''].filter(Boolean).join('\n'))
}
function clearRebootConfirmation() {
  confirmSession=null
  $('rebootRing').hidden=false
  $('rebootConfirm').hidden=true
}
on('diagnose',()=>{clearRebootConfirmation();show('statsDialog');renderStats()})
$('statsDialog').addEventListener('close',clearRebootConfirmation)
on('cancelReboot',clearRebootConfirmation)
on('rebootRing',e=>{
  if (!e?.isTrusted || !collector.canRestartRing()) return
  confirmSession=collector.active
  $('rebootRing').hidden=true
  $('rebootConfirm').hidden=false
})
on('confirmReboot',e=>{
  if (!e?.isTrusted || !confirmSession || collector.active!==confirmSession) return
  clearRebootConfirmation()
  if (!collector.requestRingRestart()) {
    put('lastError','连接状态已变化，未发送重启指令。')
    return
  }
  close('statsDialog')
  setupEvent('已确认普通重启，准备停采')
  status('重启中','正在等待本次蓝牙操作完成')
})
on('copyLinkLog',async()=>{
  const text=connectionReport()
  const area=$('linkLog')
  try {
    await navigator.clipboard.writeText(text)
    area.hidden=true
    put('copyLinkLog','已复制连接记录')
    setTimeout(()=>put('copyLinkLog','复制连接记录'),2500)
  } catch (_) {
    area.value=text
    area.hidden=false
    area.select()
  }
})
setInterval(()=>{if(!document.hidden)renderStats()},300)

const urls = []
function clearLinks() {while(urls.length) URL.revokeObjectURL(urls.pop())}
$('historyDialog').addEventListener('close',clearLinks)
function button(text,fn) {
  const b=document.createElement('button')
  b.textContent=text
  b.onclick=fn
  return b
}
async function files() {
  const box=$('files')
  clearLinks()
  box.textContent='读取本机记录…'
  put('fileMessage','')
  try {
    const list=await archive.list()
    box.textContent=list.length?'':savedError||'暂无记录。连接戒指并开启自动保存后，可在这里导出。'
    for (const f of list) {
      const row=document.createElement('div'), label=document.createElement('div'), sub=document.createElement('small')
      row.className='record'
      const date=new Date(f.at)
      label.textContent= date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate())+'  '+clock(f.at)
      const live=f.id===archive.file?.id
      sub.textContent=f.spo2!=null?'单次血氧 '+f.spo2+'%':
        (live?'录制中 · ':'')+duration(f.last-f.at)+' · 光学 '+f.ppg+' / 三轴 '+f.acc
      label.append(sub)
      const actions=document.createElement('div')
      actions.className='smallrow'
      const exportBtn=button('导出 CSV',async()=>{
        exportBtn.disabled=true
        try {
          const blob=await archive.csv(f.id)
          const name='HRing-'+f.at+'.csv'
          const link=document.createElement('a')
          link.href=URL.createObjectURL(blob)
          urls.push(link.href)
          link.download=name
          link.textContent='下载 CSV'
          link.target='_blank'
          link.rel='noopener'
          exportBtn.replaceWith(link)
          const file=new File([blob],name,{type:'text/csv'})
          if(navigator.canShare?.({files:[file]})) {
            const share=button('分享',async()=>{
              try {await navigator.share({files:[file]})}
              catch(e){if(e.name!=='AbortError') put('fileMessage','分享失败，请改用下载 CSV。')}
            })
            actions.prepend(share)
            put('fileMessage','点「分享」可选择存储到文件，也可以直接下载。')
          } else {
            put('fileMessage','文件已准备好。如果浏览器没有开始下载，请再点「下载 CSV」。')
            link.click()
          }
        } catch (_) {put('fileMessage','导出失败，请检查浏览器存储权限。');exportBtn.disabled=false}
      })
      actions.append(exportBtn)
      if(!live) {
        const remove=button('删除',async()=>{
          if (!confirm('删除 '+clock(f.at)+' 的这份本机记录？此操作无法撤销。')) return
          try {await archive.remove(f.id);await files()}
          catch(e){put('fileMessage',e.message)}
        })
        remove.className='remove'
        actions.append(remove)
      }
      row.append(label,actions)
      box.append(row)
    }
  } catch (_) {box.textContent='无法读取本机记录，请检查浏览器存储权限。'}
}
on('history',()=>{show('historyDialog');files()})
plotLabel()
controls('idle')
clearOxygen('等待三色波形')
renderOptions()
status('未连接','连接后自动开始采集')
notice(environment().issue || (interrupted?'页面已重新载入。'+($('autoConnect').checked?'正在检查上次的连接授权。':'自动连接已关闭。'):''))
restore()
