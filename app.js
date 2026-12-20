import {Collector, pickDevice, deviceProblem, browserGuide, authorizedRing, onApple} from './bluetooth.js'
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
let leaving=false, interrupted=false
// This tab's marker contains no device identifier or sensor readings.
try {
  interrupted=sessionStorage.getItem(activeKey)==='1'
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
let sums = {}
let pulseTimer, pulseAt=0, pulseCheck=0
function stopPulse() {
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
  sums={ppg:0,acc:0,jumps:[0,0],gaps:[0,0],previous:[null,null],hidden:0,pause:0,firstIssue:''}
  firstAt=lastAt=0
  connection=0
}
resetStats()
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
  if (title==='等待重连') {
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
  put('connectText', idle?(environment().issue?'如何连接':device?'开始采集':'连接戒指'):choosing?'取消':mode==='oxygen'?'取消测量':'停止采集')
  for (const id of ['three','two','measure','selectAgain','allDevices','byName']) $(id).disabled=!idle
  put('measure',mode==='oxygen'?'等待戒指确认':mode==='stream'?'请先停止采集':'单次测量')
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
  const needed = () => $('awake').checked && ['stream','oxygen'].includes(mode) && !document.hidden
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
  attempt(retries) {
    $('retryBar').hidden=true
    stopPulse()
    connection=retries+1
    sums.previous=[null,null]
    battery(null)
    if(mode==='stream') scope.reset()
    plotLabel()
  },
  state:status,
  battery,
  paused(ms) { sums.pause=Math.max(sums.pause,ms) },
  incident,
  verified(current) {
    device=current
    if (current.id && $('autoConnect').checked) preference('device',current.id)
  },
  problem(message) {
    incident(message)
    lastFailure=clock(Date.now())+' · '+message
  },
  reselect(active) { $('retryBar').hidden=!active },
  sample(wave,at) {
    const i=wave.kind==='ppg'?0:1
    if (!firstAt) firstAt=at
    lastAt=at
    const before=scope.traces[wave.kind].jumps
    scope.push(wave,at)
    if (wave.kind==='ppg' && !pulseTimer) pulseTimer=setInterval(updatePulse,UPDATE_MS)
    sums[wave.kind]+=wave.rows.length
    sums.jumps[i]+=scope.traces[wave.kind].jumps-before
    if (sums.previous[i]!=null) sums.gaps[i]=Math.max(sums.gaps[i],at-sums.previous[i])
    sums.previous[i]=at
    append(wave,at)
  },
  oxygen(reading) {
    put('oxygen',reading.percent)
    put('measured','单次测量 · '+clock(reading.time,true))
    append({kind:'spo2',percent:reading.percent},reading.time)
  },
  end(message) {
    if (!leaving) markActive(false)
    stopPulse()
    $('retryBar').hidden=true
    // A normal stop releases GATT but preserves the selected device handle.
    const clean = message.startsWith('已断开') || message.startsWith('已暂停') || message.startsWith('戒指已确认')
    if (!clean) device=null
    if (mode==='oxygen' && $('oxygen').textContent==='—') put('measured','本次未获得有效结果')
    archive.finish().then(saving)
    controls('idle')
    status(clean?'已断开':'未连接',message)
    if (!clean) {lastFailure=message;notice(message)}
    plotLabel()
    wake()
  }
})
function finishChoice() {
  clearTimeout(pendingChoice?.hint)
  clearTimeout(pendingChoice?.timeout)
  pendingChoice=null
}
function cancelChoice(message='已取消，可重新连接') {
  finishChoice()
  controls('idle')
  status('未连接',message)
  notice()
}
async function restore() {
  if (!autoPending || document.hidden || mode!=='idle') return
  autoPending=false
  if (environment().issue || !$('autoConnect').checked) return
  if (typeof navigator.bluetooth.getDevices!=='function') {
    status('未连接','请点「连接戒指」授权，连接后自动采集')
    return
  }
  const choice=pendingChoice={}
  controls('restore')
  status('自动连接','正在查找已授权的戒指')
  const known=await authorizedRing(navigator,preference('device') || '')
  if (pendingChoice!==choice) return
  finishChoice()
  controls('idle')
  if (document.hidden || leaving) {autoPending=true;return}
  if (!known) {
    status('未连接','请点「连接戒指」选择自己的 R99')
    return
  }
  device=known
  put('deviceName',device.name?.trim() || 'R99 戒指')
  begin()
}
async function begin(oxygen=false, all=onApple(navigator), repick=false) {
  if (mode!=='idle') return
  autoPending=false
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
  if (oxygen) {
    put('oxygen','—')
    put('measured','请戴稳戒指，最长等待 90 秒')
  } else {
    resetStats()
    lastFailure=''
  }
  controls(oxygen?'oxygen':'stream')
  markActive(true)
  wake()
  await collector.start(device,scope.mask,oxygen)
}
on('connect',e=>{
  if (fromSwipe(e)) return
  if (mode==='idle') begin()
  else if (pendingChoice) cancelChoice()
  else collector.stop()
})
on('measure',()=>begin(true))
on('help',()=>{refreshHelp();show('helpDialog')})
on('allDevices',()=>{close('helpDialog');begin(false,true,true)})
on('byName',()=>{close('helpDialog');begin(false,false,true)})
on('selectAgain',()=>{close('statsDialog');begin(false,undefined,true)})
on('freshDevice',e=>{
  if (fromSwipe(e) || !collector.retry) return
  // Cancel the old timer synchronously so requestDevice keeps the user gesture.
  collector.stop()
  device=null
  begin(false,undefined,true)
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
for (const id of ['filtered','raw','three','two']) on(id,()=>{
  if (id==='raw'||id==='filtered') scope.filtered=id==='filtered'
  else if (mode==='idle') scope.mask=id==='three'?7:5
  for (const [name,val] of Object.entries({filtered:scope.filtered,raw:!scope.filtered,three:scope.mask===7,two:scope.mask===5}))
    $(name).setAttribute('aria-pressed',String(val))
  scope.dirty=true
})
$('smooth').onchange=()=>{scope.smooth=$('smooth').checked;scope.dirty=true}
$('autoConnect').onchange=()=>{
  const enabled=$('autoConnect').checked
  preference('auto',enabled?'on':'off')
  if (!enabled) {
    if (mode==='restore') cancelChoice()
    preference('device',null)
  } else if (device?.id && batteryAt) preference('device',device.id)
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
document.addEventListener('visibilitychange',()=>{
  if (document.hidden) {
    if(mode==='stream') sums.hidden++
    archive.flush()
  } else {scope.resize();renderStats();restore()}
  wake()
})
window.addEventListener('pagehide',e=>{
  archive.flush()
  if(!e.persisted) {leaving=true;finishChoice();collector.leavePage()}
})
function renderStats() {
  const now=Date.now()
  if (pulseAt && now-scope.traces.ppg.end>2000) {pulseAt=0;put('bpm','—')}
  for(const k of ['ppg','acc']) put(k,mode==='stream'?scope.traces[k].rate(now):'—')
  put('elapsed',duration(lastAt-firstAt))
  put('arrival',lastAt?'最后收包 '+clock(lastAt,true):scope.preview?'示例仅供预览，未接收数据':'等待真实数据')
  if (!$('statsDialog').hasAttribute('open')) return
  const entries = {
    '采集时长':duration(lastAt-firstAt),
    '心率估算周期':'4 秒 · 绿光 PPG',
    '最近计算时间':pulseCheck?clock(pulseCheck):'—',
    '最近有效心率':pulseAt?clock(pulseAt):'—',
    '光学 / 三轴样本组':sums.ppg+' / '+sums.acc,
    '光学 / 三轴跳号':sums.jumps.join(' / '),
    '光学最大间隔':sums.gaps[0]?sums.gaps[0]+' ms':'—',
    '三轴最大间隔':sums.gaps[1]?sums.gaps[1]+' ms':'—',
    '已尝试重连':Math.max(0,connection-1)+' 次',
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
    lastFailure?'最近提示 · '+lastFailure:''].filter(Boolean).join('\n'))
}
on('diagnose',()=>{show('statsDialog');renderStats()})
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
status('未连接','连接后自动开始采集')
notice(environment().issue || (interrupted?'上次采集未正常结束，页面已重新载入。请重新连接戒指。':''))
restore()
