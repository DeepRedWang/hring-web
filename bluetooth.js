import { NAME, SERVICE, COMMAND, STREAM, Frames } from './protocol.js'
import { Session, isInfo } from './ring.js'

// Feature detection is definitive. The reported OS is used only for instructions.
export function browserGuide(nav, secure, policy) {
  const ua=nav.userAgent || ''
  const android=/Android/i.test(ua)
  const apple=/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && nav.maxTouchPoints>1)
  const embedded=/MicroMessenger|Weibo|\bFBAN\b|; wv\)/i.test(ua)
  const platform=android?'安卓':apple?'iPhone / iPad':'电脑'
  const browser=android?'Chrome':apple?'Bluefy':'Chrome 或 Edge'
  const target=platform+'上的 '+browser
  const action='请复制本页地址，用'+target+' 打开。'
  let issue=''
  if (!secure) issue='网页蓝牙需要 HTTPS，请从正式网址打开本页。'
  else if (policy?.allowsFeature?.('bluetooth')===false)
    issue='此窗口限制了蓝牙权限。请用独立浏览器标签页打开本页。'
  else if (typeof nav.bluetooth?.requestDevice!=='function')
    issue=(embedded?'内置浏览器无法使用网页蓝牙。':'当前浏览器未提供网页蓝牙。')+action
  const permission=android?'开启蓝牙，在系统中允许 Chrome 访问「附近的设备」。如系统还要求位置权限，请按提示授权。':
    apple?'打开系统蓝牙，允许 Bluefy 访问蓝牙。Safari 和 iPhone 版 Chrome 不支持直接连接。':
    '开启电脑蓝牙，确认电脑支持低功耗蓝牙，允许此网站使用蓝牙设备。'
  return {platform,browser,issue,permission,action}
}

// Must be called directly inside the click handler, before any asynchronous work.
export function pickDevice(bluetooth, all = false) {
  const options = all ? { acceptAllDevices: true } : { filters: [{ namePrefix: 'R99' }] }
  return bluetooth.requestDevice({ ...options, optionalServices: [SERVICE] })
}

export function deviceProblem(device) {
  if (typeof device?.gatt?.connect!=='function') return '浏览器未提供蓝牙 GATT 连接，请查看「连接帮助」选择兼容浏览器。'
  if (device.name && !/^R99(?:\s+[0-9A-F]{4})?$/i.test(device.name.trim()))
    return '请选择 ' + NAME + '，已取消本次连接。'
  return ''
}

function readable(e) {
  if (typeof e==='string' && e.trim()) return e.slice(0,140)
  if (!e) return '浏览器未返回错误详情'
  if (e.message==='createBLEConnection 超时') return '蓝牙连接超时，请靠近戒指并断开其他采集端'
  if (e.name === 'NotFoundError') return '没有找到匹配的蓝牙服务或特征，请重新选择 R99 戒指'
  if (e.name === 'SecurityError' || e.name === 'NotAllowedError') return '请在系统设置和浏览器中允许蓝牙访问'
  if (e.name === 'NetworkError') return '蓝牙通信中断，请靠近戒指并断开其他采集端'
  return e.message || e.description || e.name || (e.code!=null?'蓝牙错误 '+e.code:'浏览器未返回错误详情')
}

const pause = ms=>new Promise(resolve=>setTimeout(resolve,ms))
function limit(promise, ms, message) {
  let timer
  return Promise.race([promise,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error(message)),ms)
  })]).finally(()=>clearTimeout(timer))
}
export function onApple(nav) {
  return /Bluefy|iPhone|iPad|iPod/i.test(nav?.userAgent || '') ||
    (/Macintosh/i.test(nav?.userAgent || '') && nav.maxTouchPoints>1)
}

// Only use handles that the browser returns as already authorized. A missing
// saved ID must never silently switch the user to a different ring.
export async function authorizedRing(nav, id='', report=()=>{}, timeout=1600) {
  const bt=nav?.bluetooth
  if (typeof bt?.getDevices!=='function') {
    report('浏览器未提供授权列表')
    return null
  }
  try {
    const allowed=await limit(bt.getDevices(),timeout,'读取已授权设备超时')
    if (!Array.isArray(allowed)) {report('浏览器未返回设备列表');return null}
    const rings=allowed.filter(d=>d?.id && !deviceProblem(d))
    if (id) {
      const known=rings.find(d=>d.id===id)
      report(known?'已取回上次授权的戒指':'未取回上次授权的戒指',!known)
      return known || null
    }
    // Upgrade from pages that did not persist a device ID. Require one
    // unambiguous, named R99 in the browser's existing grants.
    const named=rings.filter(d=>d.name?.trim())
    report(named.length>1?'有多枚已授权的 R99':named.length?'已有一枚已授权的 R99':'未找到已授权的 R99')
    return named.length===1?named[0]:null
  } catch (e) {
    report(e?.message==='读取已授权设备超时'?e.message:'无法读取已授权设备')
    return null
  }
}

// A timed-out native connect may complete after its JS session was disposed.
// Never let its cleanup disconnect a newer session for the same device.
const owners=new Map()
function releaseLink(gatt) {
  try { Promise.resolve(gatt.disconnect()).catch(()=>{}) } catch (_) {}
}
// One adapter per attempt. Never keep services or characteristics across reconnects.
export class WebGatt {
  constructor(device, {nav=globalThis.navigator, retry=false, progress=()=>{}}={}) {
    this.device = device
    this.nav=nav
    this.retry=retry
    this.apple=onApple(nav)
    this.progress=progress
    this.step='建立蓝牙连接'
    this.id = device.id || NAME
    this.subs = []
    this.chars = new Map()
    this.closed = false
    this.onDisconnect = () => {
      this.dropped=true
      if (!this.closed) this.lost?.({deviceId:this.id, connected:false})
    }
  }
  stage(name) {
    this.step=name
    this.progress(name)
  }
  live() {
    return !this.closed && !this.dropped && this.device.gatt.connected!==false
  }
  canRepeat(error) {
    return this.live() && !this.cancelled && !['NotAllowedError','SecurityError','NotSupportedError'].includes(error?.name)
  }
  async discover(name, read) {
    this.stage(name)
    try { return await read() }
    catch (e) {
      // Service discovery may reject while the OS is still populating GATT.
      // Retry a settled read once. Never overlap a pending native operation.
      if (!this.canRepeat(e)) throw e
      this.repair?.(name)
      await pause(this.apple?750:450)
      if (!this.canRepeat(e)) throw e
      return read()
    }
  }
  invoke(o, fn) {
    const fail = error => {
      const denied = ['NotAllowedError','SecurityError'].includes(error?.name)
      o.fail({errCode:denied ? 103 : 0, errMsg:readable(error)})
    }
    Promise.resolve().then(() => {
      if (this.closed || this.dropped) throw Error('本次连接已关闭')
      return fn()
    }).then(o.success, fail)
  }
  openBluetoothAdapter(o) { o.success({}) }
  onBluetoothDeviceFound(fn) { this.found = fn }
  onBLEConnectionStateChange(fn) { this.lost = fn }
  onBLECharacteristicValueChange(fn) { this.value = fn }
  offBluetoothDeviceFound() { this.found = null }
  offBLEConnectionStateChange() { this.lost = null }
  offBLECharacteristicValueChange() { this.value = null }
  startBluetoothDevicesDiscovery(o) {
    // iOS may omit the local name. Session still checks service, model and firmware.
    this.found({devices:[{name:this.device.name || NAME, deviceId:this.id}]})
    o.success({})
  }
  stopBluetoothDevicesDiscovery(o) { o.success({}) }
  createBLEConnection(o) {
    // A pending browser connect can outlive both a tap on Stop and the
    // connection deadline. Settle the JS wait now and release a late link below.
    this.cancelOpen=()=>{
      if (!this.cancelOpen) return
      this.cancelOpen=null
      this.dispose()
      o.fail({errMsg:'已取消蓝牙连接'})
    }
    this.invoke(o, async () => {
      try {
        await this.openLink()
      } finally {
        this.cancelOpen=null
      }
    })
  }
  async openLink() {
    if (this.retry && this.device.id) {
      this.stage('重新获取已授权设备')
      const granted=await authorizedRing(this.nav,this.device.id,(reason,missing)=>{
        this.missingGrant=!!missing
        if (!this.closed) this.grant?.(reason)
      },this.apple?2600:1600)
      if (this.closed) return
      // A completed list without our ID differs from an unsupported API.
      // Never keep connecting a revoked handle or guess by device name.
      if (this.missingGrant) throw Error('未取回原戒指的授权')
      if (granted) this.device=granted
    }
    if (this.closed) return
    if (this.inBackground?.()) throw Error('返回前台后重连')
    this.key=this.device.id || this.device.gatt
    // Only a retry of our own failed session may clear a stale native link.
    // Never disconnect on a normal visibility change with a working stream.
    if (this.apple && this.retry && this.device.gatt.connected===true && !owners.has(this.key)) {
      this.stage('释放上次蓝牙连接')
      releaseLink(this.device.gatt)
      await pause(650)
      if (this.closed) return
      if (this.inBackground?.()) throw Error('返回前台后重连')
    }
    this.stage('建立蓝牙连接')
    owners.set(this.key,this)
    this.device.addEventListener('gattserverdisconnected',this.onDisconnect)
    this.connecting=true
    let server
    try {server=await this.device.gatt.connect()}
    catch (e) {
      this.openFailed=!['NotAllowedError','SecurityError'].includes(e?.name)
      throw e
    }
    finally {this.connecting=false}
    if (this.closed || this.dropped) {
      if (this.closed && !owners.has(this.key) && this.device.gatt.connected!==false)
        releaseLink(this.device.gatt)
      throw Error('连接已中断')
    }
    this.server = typeof server?.getPrimaryService==='function' ? server : this.device.gatt
    this.linked=true
    if (this.apple) await pause(this.retry?650:320)
    this.sawConnected=this.device.gatt.connected===true
  }
  getBLEDeviceServices(o) {
    this.invoke(o, async () => {
      this.service = await this.discover('查找戒指服务',()=>this.server.getPrimaryService(SERVICE))
      return { services:this.service ? [{uuid:SERVICE}] : [] }
    })
  }
  getBLEDeviceCharacteristics(o) {
    this.invoke(o, async () => {
      const characteristics = []
      for (const uuid of [COMMAND, STREAM]) {
        if (this.closed || this.dropped) throw Error('连接已中断')
        const c = await this.discover(uuid===COMMAND?'查找控制通道':'查找波形通道',
          ()=>this.service.getCharacteristic(uuid))
        this.chars.set(uuid,c)
        characteristics.push({ uuid, properties:{ write:!!(c.writeValueWithResponse || c.writeValue) } })
      }
      return {characteristics}
    })
  }
  notifyBLECharacteristicValueChange(o) {
    this.invoke(o, async () => {
      this.stage(o.characteristicId===COMMAND?'订阅控制应答':'订阅波形数据')
      const c = this.chars.get(o.characteristicId)
      const handler = ev => {
        const v = ev.target?.value ?? c.value
        if (this.closed || this.dropped || !v) return
        // Bluefy and Chromium may give views into a larger buffer.
        const bytes = ArrayBuffer.isView(v)
          ? new Uint8Array(v.buffer,v.byteOffset,v.byteLength) : new Uint8Array(v)
        this.value?.({deviceId:this.id,serviceId:SERVICE,
          characteristicId:o.characteristicId,value:bytes.slice().buffer})
      }
      c.addEventListener('characteristicvaluechanged',handler)
      this.subs.push([c,handler])
      try { await c.startNotifications() }
      catch (e) {
        if (!this.canRepeat(e)) throw e
        this.repair?.(this.step)
        if (c.stopNotifications && ((this.apple && this.retry) || /already notif/i.test(e?.message || ''))) {
          await this.renew(o.characteristicId)
        } else {
          // Keep the original listener. A second listener duplicates packets.
          await pause(this.apple?750:450)
          if (!this.canRepeat(e)) throw e
          await c.startNotifications()
        }
      }
      if (this.apple) await pause(160)
    })
  }
  async renew(uuid) {
    const c=this.chars.get(uuid)
    this.stage(uuid===COMMAND?'恢复控制应答订阅':'恢复波形订阅')
    if (!c || this.closed || this.dropped) throw Error('连接已中断')
    if (typeof c.stopNotifications==='function') {
      await limit(Promise.resolve(c.stopNotifications()),1800,'关闭旧订阅超时')
      await pause(180)
    }
    if (this.closed || this.dropped) throw Error('连接已中断')
    await limit(Promise.resolve(c.startNotifications()),2500,'重新订阅超时')
    await pause(this.apple?450:200)
  }
  writeBLECharacteristicValue(o) {
    this.invoke(o, async () => {
      if (this.writeState==='pending') throw Error('上次蓝牙写入尚未结束')
      const view=new DataView(o.value), op=view.getUint16(0)
      const sensor=view.getUint8(4)===2?'三轴':'光学'
      this.stage(({0x0200:'读取电量和固件',0x0203:'核对型号',0x030a:'读取'+sensor+'采样率',
        0x03f8:'设置'+sensor+'采样率',0x03f9:'设置光学通道',0x0316:'按用户确认重启戒指',
        0x030b:(view.getUint8(4)?'开启':'停止')+(view.getUint8(5)===2?'三轴':'光学')+'上传'})[op] || '写入蓝牙指令')
      const c = this.chars.get(COMMAND)
      this.writeState='pending'
      try {
        await this.writeFrame(c,o.value)
        this.writeState='complete'
      } catch (e) {
        this.writeState=this.canRepeat(e)?'rejected':'failed'
        throw e
      }
    })
  }
  async writeFrame(c,value) {
    // Do not split the 22-byte optical command or resend a possibly accepted write.
    if (typeof c.writeValueWithResponse === 'function') {
      try { await c.writeValueWithResponse(value) }
      catch (e) {
        // Some Web Bluetooth implementations expose an unimplemented method.
        // Only this explicit refusal permits a fallback, never a transport timeout.
        if (e.name!=='NotSupportedError' || typeof c.writeValue!=='function') throw e
        await c.writeValue(value)
      }
    } else await c.writeValue(value)
  }
  dispose() {
    if (this.closed) return
    this.closed = true
    try { this.device.removeEventListener('gattserverdisconnected',this.onDisconnect) } catch (_) {}
    for (const [c,fn] of this.subs) {
      try { c.removeEventListener('characteristicvaluechanged',fn) } catch (_) {}
    }
    this.subs.length = 0
    this.chars.clear()
    if (owners.get(this.key)===this) {
      owners.delete(this.key)
      if (!this.dropped && (this.connecting || this.device.gatt.connected!==false ||
          (this.apple && this.openFailed))) releaseLink(this.device.gatt)
    }
  }
  async closeBLEConnection(o) {
    // Bluefy can retain native notification state across a manual disconnect.
    // Unsubscribe in reverse order while the link is alive. Never write on a lost link.
    try {
      for (const [c] of this.subs.slice().reverse()) {
        if (!this.live() || this.writeState==='pending') break
        if (typeof c.stopNotifications==='function')
          await limit(Promise.resolve(c.stopNotifications()),550,'退订超时')
      }
    } catch (_) {
      // A hung ATT operation must not block a new user selection.
    } finally {
      this.dispose()
      if (this.apple) await pause(350)
      o.success({})
    }
  }
  closeBluetoothAdapter(o) { this.dispose(); o.success({}) }
}

// Web-only recovery. Setup reads can retry after the native operation
// settles. Never replay a mutating command on a missing response.
class BrowserSession extends Session {
  hold() {
    // Incoming notifications still reach the archive. Only the control loop
    // waits: background timers cannot tell a frozen web view from a dead ring.
    if (!this.held && !this.ending) this.held=new Promise(resolve=>{this.unhold=resolve})
  }
  resume() {
    this.unhold?.()
    this.held=this.unhold=null
    if (this.cancelled || this.ending || this.lost) return
    this.checkNativeConnection()
    if (this.active.length) this.returnedAt=Date.now()
  }
  checkNativeConnection() {
    // Some web views deliver neither a lifecycle event nor a disconnect
    // callback. Trust a previously observed true -> false transition.
    if (!this.connected || !this.api.sawConnected || this.api.device.gatt.connected!==false) return
    this.retrySoon=true
    this.changed({deviceId:this.deviceId,connected:false})
  }
  async waitForForeground() {
    while (this.held && !this.ending && !this.cancelled && !this.lost) await this.held
    if (!this.ending) this.check()
  }
  showBattery(info) {
    this.powerState=info && isInfo(info) && info[5]<=100 && (info[4]!==0 || info[5]>0) ? info[4] : null
    super.showBattery(info)
  }
  firstPacketWait(kind) {
    // Three-color optical startup alone has taken over 6s after the ACK on R99.
    // Allow time for BLE delivery without restarting the sensor mid-startup.
    return kind==='ppg' && this.mask===7 ? 12000 : 6000
  }
  async delay(ms) {
    const before=Date.now()
    await super.delay(ms)
    if (this.held) await this.waitForForeground()
    const latest=Math.max(this.last.ppg || 0,this.last.acc || 0)
    if (latest && Date.now()-latest>1500) {
      this.checkNativeConnection()
      this.check()
    }
    // A suspended web view can run expired timers ahead of queued BLE events.
    // Give those callbacks a turn even while waiting for a channel's first frame.
    const late=Date.now()-before-ms
    if ((late>1000 || (this.returnedAt>before && Date.now()-this.last.ppg>8000)) &&
        this.active.length && !this.ending) {
      if (late>1000) this.paused?.(late)
      await super.delay(1500)
      if (this.held) await this.waitForForeground()
    }
  }
  async onStall(now) {
    this.check()
    const latest=()=>this.motion?Math.max(this.last.ppg,this.last.acc):this.last.ppg
    const oldest=()=>this.motion?Math.min(this.last.ppg,this.last.acc):this.last.ppg
    const allQuiet=now-latest()>8000
    const label=!this.motion?'光学':allQuiet?'光学和三轴':now-this.last.ppg>12000?'光学':'三轴'
    const reason=label+'停包'
    this.incident?.(reason)
    // STREAM carries both channels. Never unsubscribe a healthy channel to
    // recover the other one. Only cycle the subscription on a silent live link.
    const live=()=>!this.api.dropped && this.api.device.gatt.connected!==false
    if (!live()) {
      this.connected=false
      throw Error(reason+'，蓝牙连接已失效')
    }
    const resumed=()=>Date.now()-oldest()<8000
    this.state('等待数据',reason+'，等待延迟的数据')
    await super.delay(1500)
    if (this.held) await this.waitForForeground()
    if (this.changeRequested()) return
    if (allQuiet && !resumed() && live() && this.returnedAt && latest()<=this.returnedAt) {
      // Probe the control channel once, before touching a notification
      // subscription on a possibly defunct native connection.
      this.returnedAt=0
      this.state('恢复中','已回到前台，正在确认戒指能否应答')
      const info=await this.command(0x0200,[71,67]).catch(()=>null)
      this.check()
      if (!info || !isInfo(info)) {
        if (!resumed()) {
          this.uncertain=true
          this.retrySoon=true
          throw Error('回到前台后戒指未应答')
        }
      } else this.showBattery(info)
      if (this.changeRequested()) return
    }
    // A valid wear report still reaches us over the control characteristic.
    // Preserve the link and any live ACC upload while waiting for contact.
    if (!resumed() && live() && this.opticalStatus>0 && (!this.motion || Date.now()-this.last.acc<4000)) {
      await this.restartSilentChannel('ppg')
    } else if (this.motion && !resumed() && live() && Date.now()-latest()<4000) {
      const kind=this.last.ppg<this.last.acc?'ppg':'acc'
      if (Date.now()-this.last[kind]>12000) await this.restartSilentChannel(kind)
    }
    if (!resumed() && allQuiet && live() && Date.now()-latest()>8000 &&
        (!this.renewedAt || now-this.renewedAt>=30000)) {
      this.renewedAt=Date.now()
      this.state('恢复中','蓝牙尚未报告断开，正在恢复波形订阅')
      this.parsers[STREAM]=new Frames()
      try { await this.api.renew(STREAM) }
      catch (e) { throw Error(reason+'，恢复订阅失败 · '+readable(e)) }
      const end=Date.now()+3500
      while (!resumed() && Date.now()<end) await super.delay(100)
    }
    this.check()
    if (this.changeRequested()) return
    if (!resumed() && allQuiet && live() && Date.now()-latest()>8000 &&
        (!this.lastRestart || now-this.lastRestart>=60000)) {
      // GATT.connected may remain true for a dead peripheral. Only restart
      // the streams after one fresh, validated status reply on this link.
      this.state('恢复中','波形仍未恢复，正在确认戒指能否应答')
      const info=await this.command(0x0200,[71,67]).catch(()=>null)
      this.check()
      if (!info || !isInfo(info)) {
        this.uncertain=true
        throw Error(reason+'，设备状态未确认，释放连接后重试')
      }
      this.showBattery(info)
      if (this.changeRequested()) return
      if (!resumed() && live() && Date.now()-latest()>8000 && info[4]===0) {
        this.lastRestart=now
        this.restartRequested=true
        this.restarting?.()
        return
      }
    }
    if (!resumed()) throw Error(reason+'，未收到蓝牙断开事件')
    this.recovered?.()
    this.state('采集中',this.motion?'光学与三轴已恢复，沿用当前连接':'光学已恢复，沿用当前连接')
  }
  async restartSilentChannel(kind) {
    const optical=kind==='ppg', label=optical?'光学':'三轴'
    if (optical && this.opticalStatus>0) {
      if (await this.waitForSensor(this.opticalStatus)) await this.begin(kind)
      return
    }
    this.state('恢复中',label+'停包，保留另一路数据并尝试恢复')
    // Both channels share the same GATT characteristic. Leave notifications
    // and the other sensor running. Use only acknowledged, serialized writes.
    const ack=await this.command(0x030b,[0,optical?4:2])
    if (ack.length!==1 || ack[0]!==0) throw Error(label+'停止未确认')
    this.active=this.active.filter(k=>k!==kind)
    delete this.last[kind]
    await this.delay(250)
    if (this.changeRequested()) return
    await this.rate(optical?0:2)
    if (this.changeRequested()) return
    await super.begin(kind)
    const until=Date.now()+this.firstPacketWait(kind)
    while (!this.last[kind] && !this.changeRequested() && Date.now()<until) await this.delay(100)
    if (!this.last[kind] && !this.changeRequested()) {
      if (!optical) return this.pauseSilentMotion()
      if (optical && this.opticalStatus>0) {
        if (await this.waitForSensor(this.opticalStatus)) await this.begin(kind)
      } else throw Error(label+'重启后仍停包')
    }
  }
  async pauseSilentMotion(reason) {
    // A silent ACC must not tear down good PPG. Only park it after the
    // device explicitly confirms its stop. A stalled link still recovers normally.
    if (!this.api.live() || this.uncertain || !this.active.includes('ppg') ||
        !this.last.ppg || Date.now()-this.last.ppg>=2000) throw Error('重启后仍未收到三轴数据')
    const ack=await this.command(0x030b,[0,2])
    if (ack.length!==1 || ack[0]!==0) throw Error('三轴停止未确认')
    this.active=this.active.filter(k=>k!=='acc')
    delete this.last.acc
    throw reason || Object.assign(Error('三轴已应答但未出数'),{accSilent:true})
  }
  async waitMotionFrame() {
    const until=Date.now()+this.firstPacketWait('acc')
    while (!this.last.acc && !this.changeRequested() && Date.now()<until) await this.delay(100)
    if (this.changeRequested()) return false
    if (!this.last.acc) await this.pauseSilentMotion()
    return true
  }
  async wakeMotion(idleRateError) {
    // Some sessions keep reading the idle rate after a successful SET.
    // Try configuration once with an awake sensor, without stopping PPG.
    // Probe samples never enter the plot, rate statistics or recording.
    this.motionStep?.('连续回读 12.5 Hz，正在唤醒三轴')
    this.state('采集中','光学继续采集，正在检查三轴是否能出数')
    delete this.last.acc
    try {
      await super.begin('acc')
    } catch (e) {
      if (!e.startRefused || this.last.acc) throw e
      this.active=this.active.filter(k=>k!=='acc')
      throw idleRateError
    }
    if (!await this.waitMotionFrame()) return
    // Wait through short optical delivery gaps before issuing another command.
    while (!this.changeRequested() && Date.now()-this.last.ppg>=1500) {
      if (Date.now()-this.last.ppg>=8000) throw Error('唤醒三轴时光学停包')
      await this.delay(100)
    }
    if (this.changeRequested()) return
    this.motionStep?.('收到三轴探测包，核对 100 Hz')
    try { await this.rate(2) }
    catch (e) {
      if (e.accReadback!==12.5 || this.uncertain) throw e
      return this.pauseSilentMotion(e)
    }
    // The first packet after changing rate can straddle both settings.
    delete this.last.acc
    if (!await this.waitMotionFrame()) return
    delete this.last.acc
  }
  async waitForSensor(code) {
    const ack=await this.command(0x030b,[0,4])
    if (ack.length!==1 || ack[0]!==0) throw Error('光学通道停止未确认')
    this.active=this.active.filter(k=>k!=='ppg')
    delete this.last.ppg
    this.opticalStatus=null
    const noContact=code===1
    this.sensorWait?.(code)
    // Dual optics can run with motion immediately. Three-color mode must
    // still observe its 10 s optical lead-in before starting ACC.
    if (noContact && this.motion && this.mask===5 && !this.active.includes('acc') && !this.changeRequested()) {
      await this.rate(2)
      if (this.changeRequested()) return false
      await super.begin('acc')
    }
    this.state(noContact?'等待佩戴':'传感器异常',noContact?
      '戒指未检测到佩戴。请将感应窗贴紧指腹，光学将自动重试。':
      '戒指报告光学传感器异常，稍后自动重试。')
    const until=Date.now()+(noContact?15000:30000)
    while (!this.changeRequested() && Date.now()<until) await this.delay(200)
    if (this.changeRequested()) return false
    if (Date.now()>=this.nextBattery) {
      const info=await this.command(0x0200,[71,67])
      if (!isInfo(info)) throw Error('无法确认戒指充电状态')
      this.showBattery(info)
      if (info[4]===2 || info[4]===3) {
        await this.waitOffDock()
        return false
      }
    }
    await this.rate(0)
    return !this.changeRequested()
  }
  async command(op,payload) {
    if (this.held && !this.ending) await this.waitForForeground()
    const setup=!this.ending && !this.test && !this.active.length
    if (setup && this.cautious) await this.delay(180)
    try {
      return await super.command(op,payload)
    } catch(e) {
      const silent=this.api.writeState==='complete' && e.message===op.toString(16)+' 未应答'
      if (!setup || ![0x0200,0x0203,0x030a].includes(op) || !this.connected || !this.api.live() ||
          e.auth || e.permanent || (!silent && this.api.writeState!=='rejected')) throw e
      this.check()
      this.api.repair?.(this.api.step)
      if (silent) {
        this.state('恢复中','读取未应答，正在原连接上恢复控制订阅')
        this.parsers[COMMAND]=new Frames()
        await this.api.renew(COMMAND)
      } else {
        await this.delay(750)
      }
      this.check()
      if (!this.api.live()) throw e
      const data=await super.command(op,payload)
      this.uncertain=false
      return data
    }
  }
  async waitForLateOptics() {
    // A live control channel and a silent sensor do not imply a lost link.
    // Give delayed frames a chance before one final in-place restart.
    const info=await this.command(0x0200,[71,67]).catch(()=>null)
    this.check()
    if (!info || !isInfo(info)) {
      this.uncertain=true
      throw Error('光学无首包，戒指状态未确认')
    }
    this.showBattery(info)
    if (this.last.ppg || this.changeRequested()) return
    if (info[4]===2 || info[4]===3) {
      await this.waitOffDock()
      return
    }
    this.api.stage('等待光学首包')
    this.api.repair?.('等待光学首包')
    this.state('等待数据','戒指仍能应答，保留连接等待光学首包')
    const end=Date.now()+15000
    while (Date.now()<end && !this.changeRequested() && !this.last.ppg && !(this.opticalStatus>0))
      await this.delay(150)
  }
  async waitOffDock() {
    for (;;) {
      this.state('充电中','取下戒指并戴好后自动恢复采集')
      await this.delay(4000)
      if (this.changeRequested()) return
      const info=await this.command(0x0200,[71,67])
      if (!isInfo(info)) throw Error('无法确认戒指充电状态')
      this.showBattery(info)
      if (info[4]!==2 && info[4]!==3) {
        this.restartRequested=true
        return
      }
    }
  }
  async motionWhileLow() {
    // On low power the optical start can be acknowledged without producing
    // a single frame. Leave the shared notification subscription intact.
    if (this.active.includes('ppg')) {
      this.state('等待数据','光学暂未出数，正在核对戒指电量和连接')
      const info=await this.command(0x0200,[71,67]).catch(()=>null)
      this.check()
      if (!info || !isInfo(info)) {
        this.uncertain=true
        throw Error('光学停包，无法确认戒指状态')
      }
      this.showBattery(info)
      if (this.changeRequested()) return
      if (this.powerState===2 || this.powerState===3) return this.waitOffDock()
      if (this.powerState!==1 || this.opticalStatus>0) {
        this.restartRequested=true
        return
      }
      if (this.last.ppg && Date.now()-this.last.ppg<8000) return
      const ack=await this.command(0x030b,[0,4])
      if (ack.length!==1 || ack[0]!==0) throw Error('光学停止未确认')
      this.active=this.active.filter(k=>k!=='ppg')
      delete this.last.ppg
    }
    if (this.changeRequested()) return
    await this.rate(2)
    if (this.changeRequested()) return
    await this.begin('acc')
    if (this.changeRequested()) return
    this.state('采集中','戒指电量低，光学未出数。三轴正常，请给戒指充电。')
    let checkAt=Date.now()+20000
    while (!this.changeRequested()) {
      await this.delay(350)
      if (this.changeRequested()) return
      const now=Date.now()
      if (now-this.last.acc>12000) throw Error('低电量，三轴已停包')
      if (now<checkAt || now-this.last.acc>=2000) continue
      const info=await this.command(0x0200,[71,67])
      if (!isInfo(info)) throw Error('无法确认戒指充电状态')
      this.showBattery(info)
      if (this.powerState===0) {
        this.restartRequested=true
        return
      }
      if (this.powerState===2 || this.powerState===3) {
        const ack=await this.command(0x030b,[0,2])
        if (ack.length!==1 || ack[0]!==0) throw Error('三轴停止未确认')
        this.active=this.active.filter(k=>k!=='acc')
        delete this.last.acc
        await this.waitOffDock()
        return
      }
      checkAt=Date.now()+20000
    }
  }
  async begin(kind) {
    const optical=kind==='ppg', label=optical?'光学':'三轴'
    if (!optical && this.active.includes('acc')) {
      if (!this.last.acc || Date.now()-this.last.acc>12000) await this.restartSilentChannel('acc')
      return
    }
    let retries=0, refused=false
    while (!this.changeRequested()) {
      this.check()
      try {
        await super.begin(kind)
      } catch (e) {
        // Only an explicit one-byte refusal permits a fresh start. Never
        // replay an unconfirmed start, which may already be running.
        if (!optical || refused || !e.startRefused || this.last.ppg || !this.api.live()) throw e
        refused=true
        this.active=this.active.filter(k=>k!==kind)
        this.api.repair?.('开启光学上传')
        const info=await this.command(0x0200,[71,67])
        if (!isInfo(info)) throw Error('光学启动被拒绝，设备状态未确认')
        this.showBattery(info)
        if (info[4]===2 || info[4]===3) {
          await this.waitOffDock()
          return
        }
        if (info[4]===1 && this.motion) return this.motionWhileLow()
        if (info[4]!==0) throw e
        this.state('等待数据','戒指暂未接受光学启动，保留连接，稍后再试一次')
        await this.delay(3000)
        continue
      }
      this.api.stage('等待'+label+'首包')
      if (!optical) this.motionStep?.('已回读 100 Hz，等待三轴首包')
      this.state('等待数据',(retries?'已重启通道，':'已确认 100 Hz，')+'等待'+label+'首包')
      const start=Date.now()
      while (!this.last[kind] && !this.changeRequested() && Date.now()-start<this.firstPacketWait(kind)) {
        if (optical && this.opticalStatus>0 && Date.now()-start>=4000) break
        await this.delay(100)
      }
      if (optical && retries===1 && !this.last.ppg && !(this.opticalStatus>0) && !this.changeRequested())
        await this.waitForLateOptics()
      if (this.last[kind] || this.changeRequested()) return
      if (optical && this.motion && this.powerState===1 && !(this.opticalStatus>0))
        return this.motionWhileLow()
      if (optical && this.opticalStatus>0) {
        if (!await this.waitForSensor(this.opticalStatus)) return
        retries=0
        continue
      }
      if (!optical && retries>=1) return this.pauseSilentMotion()
      if (retries>=2) throw Error('重启后仍未收到'+label+'数据')
      retries++
      if (retries===1) this.api.repair?.('等待'+label+'首包')
      this.state('恢复中',label+'没有出数，正在单独重启该通道')
      const ack=await this.command(0x030b,[0,optical?4:2])
      if (ack.length!==1 || ack[0]!==0) throw Error(label+'通道停止未确认')
      this.active=this.active.filter(k=>k!==kind)
      delete this.last[kind]
      await this.delay(250)
      if (optical) {
        if (!this.active.includes('acc')) {
          this.parsers[STREAM]=new Frames()
          await this.api.renew(STREAM)
        }
        this.check()
        await this.rate(0)
        await this.setOptics(this.mask)
        await this.delay(600)
      } else {
        // Firmware 0.01 resets ACC to 12.5 Hz on stop. Do not disturb live PPG.
        await this.rate(2)
      }
    }
  }
  changeRequested() {
    return this.rebootRequested || this.restartRequested || this.mask!==this.requestedMask || this.configuredMotion!==this.requestedMotion
  }
  canRestartRing() {
    return !!(this.motionFailure && !this.motion && this.configuredMotion && this.active.includes('ppg') &&
      !this.active.includes('acc') && this.last.ppg && Date.now()-this.last.ppg<2000 &&
      this.powerState===0 && this.connected && this.api.live() && !this.changeRequested() &&
      !this.pending && !this.uncertain && !this.cancelled && !this.ending)
  }
  async restartRing() {
    this.check()
    if (!this.rebootRequested || this.active.length || this.uncertain || !this.api.live())
      throw Error('未满足停采条件，已取消重启')
    if (this.restore) {
      await this.setOptics(5)
      this.restore=false
    }
    // Recheck the live device and power state after the last stop ACK.
    const model=await this.command(0x0203,[71,80])
    const info=await this.command(0x0200,[71,67])
    this.check()
    if (String.fromCharCode(...model).replace(/\0+$/,'')!=='YC162R99' || !isInfo(info) ||
        info[4]!==0 || info[5]<1 || info[5]>100 || this.uncertain || !this.api.live())
      throw Error('型号、电量或连接状态异常，已取消重启')
    // YCBTClient.appShutDown(3) is the manufacturer's ordinary reboot.
    // This action is never replayed, including on a lost acknowledgement.
    this.rebootSent=true
    this.rebootRequested=false
    const ack=await this.command(0x0316,[3])
    this.rebootConfirmed=ack.length===1 && ack[0]===0
    if (this.rebootConfirmed) await this.delay(1000)
  }
  async opticalOnly(joinSoon=false) {
    if (!this.active.includes('ppg')) {
      this.state('配置中','正在回读光学采样率')
      await this.rate(0)
      this.restore=this.mask===7
      await this.setOptics(this.mask)
      await this.delay(600)
      if (this.changeRequested()) return
      await this.begin('ppg')
    }
    if (this.changeRequested()) return
    const lead=this.mask===7?10000:2000
    const detail=joinSoon?'已收到光学波形，连续出数 '+lead/1000+' 秒后'+(this.motionHold?'重试三轴':'加入三轴'):
      this.configuredMotion?'光学正常，'+this.motionHold+'，稍后自动重试':'仅采光学，三轴已关闭'
    this.state('采集中',detail)
    let first=this.last.ppg
    const retryAt=Date.now()+60000
    while (!this.changeRequested()) {
      await this.delay(350)
      if (this.changeRequested()) return
      const now=Date.now()
      if (now-this.last.ppg>8000) {
        await this.onStall(now)
        first=this.last.ppg
      } else if (this.configuredMotion && now-this.last.ppg<1000 &&
          (joinSoon ? this.last.ppg-first>=lead : now>=retryAt)) {
        // Never stop an active PPG stream for the ACC readback retry.
        try { await this.rate(2) }
        catch (e) {
          if (e.accReadback!==12.5 || !this.idleRateConfirmed || this.uncertain ||
              this.changeRequested() || this.active.includes('acc') || !this.api.live() ||
              Date.now()-this.last.ppg>=1500 ||
              !this.claimMotionProbe?.()) throw e
          await this.wakeMotion(e)
        }
        if (this.changeRequested()) return
        this.motion=true
        this.motionHold=''
        this.idleRateConfirmed=false
        this.motionRate?.(100)
        if (this.active.includes('acc')) {
          this.motionStep?.('已回读 100 Hz，等待三轴首包')
          if (!await this.waitMotionFrame()) return
        } else await this.begin('acc')
        if (!this.changeRequested()) await super.watchBoth(()=>this.changeRequested())
        return
      } else if (now>=this.nextBattery && now-this.last.ppg<1500 && this.connected && !this.pending) {
        const info=await this.command(0x0200,[71,67]).catch(()=>null)
        this.showBattery(info)
      }
    }
  }
  async stream(mask,motion=true) {
    this.requestedMask=mask
    this.requestedMotion=motion
    // Mode changes run in this same serialized loop, never directly from a tap.
    for (;;) {
      this.restartRequested=false
      this.mask=this.requestedMask
      this.configuredMotion=this.motion=this.requestedMotion
      this.motionHold=''
      this.idleRateConfirmed=false
      this.motionFailure=false
      // After a pre-wave failure, keep the first critical path optical-only.
      // The user's motion preference and requested sample rate stay unchanged.
      let defer=this.cautious && this.motion && this.powerState!==1
      if (defer) this.motion=false
      while (!this.changeRequested()) {
        try {
          if (this.motion) await super.stream(this.mask,()=>this.changeRequested())
          else await this.opticalOnly(defer)
          break
        } catch (e) {
          // Only a verified idle rate or a confirmed stop permits deferral.
          if ((e.accReadback!==12.5 && !e.accSilent) || this.active.includes('acc') || this.uncertain) throw e
          this.check()
          // If setup failed before PPG was enabled, try again once after
          // the optical lead-in. Further attempts remain one minute apart.
          defer=!this.active.includes('ppg')
          this.motion=false
          this.motionFailure=!!(e.accSilent || this.idleRateConfirmed)
          this.idleRateConfirmed=e.accReadback===12.5
          this.motionHold=e.accSilent?'三轴已应答但未出数':'三轴回读 12.5 Hz'
          this.motionRate?.(e.accReadback ?? null,this.motionHold,defer)
        }
      }
      this.check()
      if (this.rebootRequested) this.state('重启中','正在停止上传并核对戒指状态')
      else if (this.restartRequested) this.state('恢复中','戒指仍能应答，正在原连接上重启采集')
      else this.state('切换中','正在停采并切换采集通道')
      while (this.active.length) {
        const kind=this.active[this.active.length-1]
        const ack=await this.command(0x030b,[0,kind==='ppg'?4:2])
        if (ack.length!==1 || ack[0]!==0) throw Error('切换通道时停止采集未获确认')
        this.active.pop()
      }
      await super.delay(300)
      this.last={}
      this.parsers[STREAM]=new Frames()
      this.switched?.()
      if (this.rebootRequested) return this.restartRing()
      // Stopping ACC can reset its rate. The next pass reads both rates back.
    }
  }
}

export class Collector {
  constructor(hooks, nav=globalThis.navigator) {
    this.hooks = hooks
    this.nav=nav
    this.active = null
    this.retry = null
    this.retryAt = 0
    this.device = null
    this.retries = 0
  }
  async start(device, mask, motion=true) {
    if (this.active || this.retry) return
    const problem = deviceProblem(device)
    if (problem) return this.hooks.end(problem)
    this.device = device
    this.mask = mask
    this.motion = motion
    this.retries = 0
    this.startupFailures=0
    this.afterBackground=false
    this.offerSearch=false
    this.lastWake=0
    this.motionProbeUsed=false
    this.rebootUsed=false
    this.stopping = false
    await this.attempt()
  }
  setMask(mask) {
    if (mask!==5 && mask!==7) return
    this.mask=mask
    if (this.active && !this.stopping)
      this.active.requestedMask=mask
  }
  setMotion(enabled) {
    this.motion=enabled
    if (this.active && !this.stopping) this.active.requestedMotion=enabled
  }
  canRestartRing() {
    return !this.rebootUsed && !this.stopping && !!this.active?.canRestartRing()
  }
  requestRingRestart() {
    if (!this.canRestartRing()) return false
    this.rebootUsed=true
    this.active.rebootRequested=true
    return true
  }
  background() {
    if (this.backgrounded) return
    this.backgrounded=true
    if (this.stopping) return
    if (this.retry) {
      this.clearRetry()
      this.retry={}
    }
    this.active?.hold()
  }
  foreground(source='visible') {
    const returning=this.backgrounded
    this.backgrounded=false
    if (this.stopping) return
    if (returning && (this.active || this.retry)) this.afterBackground=true
    if (this.retry) return this.retryNow(source)
    const s=this.active
    if (!returning || !s) return
    s.resume()
    if (s.lost || s.ending) s.retrySoon=true
    // Give iOS time to dispatch a connect that completed while the page
    // was frozen. A still-pending old connect should not block the next one.
    if (s.api.connecting) {
      clearTimeout(s.resumeTimer)
      s.resumeTimer=setTimeout(()=>{
        if (this.active!==s || this.backgrounded || this.stopping || !s.api.connecting) return
        s.retrySoon=true
        s.api.cancelOpen?.()
      },1500)
    }
  }
  clearRetry() {
    clearTimeout(this.retry?.timer)
    this.retry=null
    this.retryAt=0
    this.unwatch?.()
    this.unwatch=null
  }
  retryNow(source='button') {
    // A retry always reuses the authorized handle. It never opens the chooser.
    if (!this.retry || this.active || this.stopping || this.backgrounded) return false
    this.clearRetry()
    this.hooks.retrying?.(source)
    this.attempt()
    return true
  }
  scheduleRetry(seconds,listen) {
    const device=this.device
    const timer=this.retry={}
    if (this.backgrounded) return
    if (seconds) timer.timer=setTimeout(()=>{
      if (this.retry===timer) this.retryNow('timer')
    },seconds*1000)
    const start=Date.now()
    this.retryAt=seconds?start+seconds*1000:0
    // At the retry limit, a new advertisement can still wake this exact
    // device. There is no recurring timer on an unusable native handle.
    if (!listen || !device.id || typeof device.watchAdvertisements!=='function' ||
        typeof AbortController!=='function' || start-this.lastWake<8000) return
    const controller=new AbortController()
    let quietTimer
    const wake=event=>{
      if (this.retry!==timer || quietTimer || this.stopping ||
          (event.device && event.device.id!==device.id)) return
      // Allow the previous native disconnect to finish, even on a fast beacon.
      quietTimer=setTimeout(()=>{
        if (this.retry!==timer || this.stopping) return
        this.lastWake=Date.now()
        this.retryNow('nearby')
      },Math.max(0,start+1400-Date.now()))
    }
    const cleanup=this.unwatch=()=>{
      clearTimeout(quietTimer)
      try {device.removeEventListener('advertisementreceived',wake)} catch (_) {}
      controller.abort()
    }
    try {
      device.addEventListener('advertisementreceived',wake)
      Promise.resolve(device.watchAdvertisements({signal:controller.signal})).catch(cleanup)
    } catch (_) { cleanup() }
  }
  async attempt() {
    const h = this.hooks
    const started=Date.now()
    let handshake=false, received=false
    const radio = new WebGatt(this.device,{
      nav:this.nav,retry:this.retries>0,
      progress:stage=>{
        if (!this.stopping && !received) h.stage?.(stage)
        if (!this.stopping && !handshake) h.state('连接中',stage)
      }
    })
    radio.inBackground=()=>this.backgrounded
    radio.grant=reason=>h.grant?.(reason)
    radio.repair=stage=>{
      if (this.stopping) return
      h.setupRetry?.(stage)
      h.state('恢复中',stage+'，正在原连接上重试')
    }
    const s = this.active = new BrowserSession(radio, (title,detail) => {
      if (!this.stopping) h.state(title,detail)
    }, (packet,at) => {
      // Motion becomes true only after the probe and transition frame.
      if (packet.kind==='acc' && !s.motion) return
      if (!received) {
        received=true
        this.startupFailures=0
        this.offerSearch=false
        this.afterBackground=false
        s.cautious=false
        h.firstPacket?.(at-started,packet.kind)
      }
      h.sample(packet,at)
    }, (v,t) => h.battery(v,t))
    s.cautious=this.startupFailures>0
    s.claimMotionProbe=()=>{
      if (this.motionProbeUsed || this.stopping) return false
      this.motionProbeUsed=true
      return true
    }
    s.paused=ms=>h.paused?.(ms)
    s.incident=reason=>h.incident?.(reason)
    s.recovered=()=>h.recovered?.()
    s.sensorWait=code=>h.sensorWait?.(code)
    s.restarting=()=>h.restarting?.()
    s.motionRate=(...args)=>h.motionRate?.(...args)
    s.motionStep=text=>h.motionStep?.(text)
    s.switched=()=>h.switched?.()
    h.attempt(this.retries,s.cautious)
    let message = '', retry = false, waitForDevice = false
    try {
      await s.connect()
      s.check()
      this.device=radio.device
      handshake=true
      h.verified?.(this.device)
      await s.stream(this.mask,this.motion)
    } catch (e) {
      if (!this.stopping && !s.rebootSent) {
        retry = !e.permanent && !e.auth
        const linked=!!radio.linked
        const disconnected=linked && radio.device.gatt.connected===false
        waitForDevice=!linked || disconnected || !!radio.dropped
        if (disconnected) s.connected=false
        const released=retry && linked && !radio.dropped && !disconnected
        const cause=radio.dropped?'浏览器报告蓝牙断开':disconnected?'浏览器显示蓝牙已断开':
          released?'网页将主动重连':''
        const reason=radio.dropped||disconnected?cause:readable(e)+(cause?'，'+cause:'')
        message = (received?'':radio.step+' · ')+reason
        if (retry && !received) this.startupFailures++
        h.problem?.(message, !handshake, !!radio.dropped, {
          beforeFirst:!received, step:radio.step, elapsed:Date.now()-started, released,
          cause:cause || (radio.missingGrant?'未取回原授权':
            e.message==='createBLEConnection 超时'?'蓝牙连接超时':linked?'设置未通过':'尚未建立连接')
        })
      }
    } finally {
      clearTimeout(s.resumeTimer)
      if (s.rebootSent) {
        radio.dispose()
        s.connected=false
        if (!this.stopping) {
          retry=true
          message=s.rebootConfirmed?'戒指已确认重启请求，等待恢复广播':'未收到重启确认，将重新核对设备'
          h.ringRestart?.(message)
        }
      }
      let clean = false
      try { clean = await s.close() } catch (_) {}
      radio.dispose()
      this.active = null
      if (retry && !this.stopping) {
        if (this.device.id && this.device.id===radio.device.id) this.device=radio.device
        const delays=waitForDevice?[3,5,8,10,10]:[3,6,12,20,30]
        const bounded=onApple(this.nav) || this.afterBackground || radio.missingGrant
        const paused=bounded && this.startupFailures>=3
        this.offerSearch=!!(radio.missingGrant || (this.afterBackground && this.startupFailures) ||
          (bounded && this.startupFailures>=2))
        let seconds = this.startupFailures ? delays[Math.min(4,this.startupFailures-1)] :
          [3,5,8,12][Math.min(3,this.retries)]
        if (s.rebootSent) seconds=10
        else if (paused) seconds=0
        else if (s.retrySoon) seconds=0.5
        this.retries++
        this.scheduleRetry(seconds,waitForDevice)
        h.state(paused?'重连暂停':'等待重连',message)
        h.retryWait?.(this.device)
      } else h.end(message || (clean ? '已断开连接，可重新开始采集' : '已断开，未收到完整停采确认'))
    }
  }
  stop() {
    this.stopping = true
    if (this.retry) {
      this.clearRetry()
      this.hooks.end('已暂停自动重连')
    } else if (this.active) {
      this.active.cancelled = true
      this.active.resume()
      this.active.api.cancelled=true
      this.active.api.cancelOpen?.()
      this.hooks.state('停止中','正在关闭传感器并断开连接')
    }
  }
  leavePage() {
    this.stop()
    // During a non-cached navigation the event loop may never run again.
    // Release the native connection now. Normal stops still wait for ACKs.
    if (this.active) {
      this.active.connected=false
      this.active.api.dispose()
    }
  }
}
