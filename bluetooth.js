import { NAME, SERVICE, COMMAND, STREAM } from './protocol.js'
import { Session } from './ring.js'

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
  if (e.name === 'NotFoundError') return '没有找到匹配的蓝牙服务或特征，请重新选择 R99 戒指'
  if (e.name === 'SecurityError' || e.name === 'NotAllowedError') return '请在系统设置和浏览器中允许蓝牙访问'
  if (e.name === 'NetworkError') return '蓝牙通信中断，请靠近戒指并断开其他采集端'
  return e.message || '蓝牙通信失败'
}

// One adapter per attempt. Never keep services or characteristics across reconnects.
export class WebGatt {
  constructor(device) {
    this.device = device
    this.id = device.id || NAME
    this.subs = []
    this.chars = new Map()
    this.closed = false
    this.onDisconnect = () => {
      if (!this.closed) this.lost?.({deviceId:this.id, connected:false})
    }
  }
  invoke(o, fn) {
    const fail = error => {
      const denied = ['NotAllowedError','SecurityError'].includes(error.name)
      o.fail({errCode:denied ? 103 : 0, errMsg:readable(error)})
    }
    Promise.resolve().then(() => {
      if (this.closed) throw Error('本次连接已关闭')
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
    this.invoke(o, async () => {
      this.device.addEventListener('gattserverdisconnected',this.onDisconnect)
      const server = await this.device.gatt.connect()
      if (this.closed) return
      this.server = server || this.device.gatt
    })
  }
  getBLEDeviceServices(o) {
    this.invoke(o, async () => {
      this.service = await this.server.getPrimaryService(SERVICE)
      return { services:this.service ? [{uuid:SERVICE}] : [] }
    })
  }
  getBLEDeviceCharacteristics(o) {
    this.invoke(o, async () => {
      const characteristics = []
      for (const uuid of [COMMAND, STREAM]) {
        if (this.closed) break
        const c = await this.service.getCharacteristic(uuid)
        this.chars.set(uuid,c)
        characteristics.push({ uuid, properties:{ write:!!(c.writeValueWithResponse || c.writeValue) } })
      }
      return {characteristics}
    })
  }
  notifyBLECharacteristicValueChange(o) {
    this.invoke(o, async () => {
      const c = this.chars.get(o.characteristicId)
      const handler = ev => {
        const v = ev.target?.value ?? c.value
        if (this.closed || !v) return
        // Bluefy and Chromium may give views into a larger buffer.
        const bytes = ArrayBuffer.isView(v)
          ? new Uint8Array(v.buffer,v.byteOffset,v.byteLength) : new Uint8Array(v)
        this.value?.({deviceId:this.id,serviceId:SERVICE,
          characteristicId:o.characteristicId,value:bytes.slice().buffer})
      }
      c.addEventListener('characteristicvaluechanged',handler)
      this.subs.push([c,handler])
      await c.startNotifications()
    })
  }
  writeBLECharacteristicValue(o) {
    this.invoke(o, async () => {
      const c = this.chars.get(COMMAND)
      // Do not split the 22-byte optical command or resend a possibly accepted write.
      if (typeof c.writeValueWithResponse === 'function') {
        try { await c.writeValueWithResponse(o.value) }
        catch (e) {
          // Some Web Bluetooth implementations expose an unimplemented method.
          // Only this explicit refusal permits a fallback, never a transport timeout.
          if (e.name!=='NotSupportedError' || typeof c.writeValue!=='function') throw e
          await c.writeValue(o.value)
        }
      } else await c.writeValue(o.value)
    })
  }
  dispose() {
    if (this.closed) return
    this.closed = true
    this.device.removeEventListener('gattserverdisconnected',this.onDisconnect)
    for (const [c,fn] of this.subs) c.removeEventListener('characteristicvaluechanged',fn)
    this.subs.length = 0
    this.chars.clear()
    try { this.device.gatt.disconnect() } catch (_) {}
  }
  closeBLEConnection(o) { this.dispose(); o.success({}) }
  closeBluetoothAdapter(o) { this.dispose(); o.success({}) }
}

export class Collector {
  constructor(hooks) {
    this.hooks = hooks
    this.active = null
    this.retry = null
    this.device = null
    this.retries = 0
  }
  async start(device, mask, oxygen = false) {
    if (this.active || this.retry) return
    const problem = deviceProblem(device)
    if (problem) return this.hooks.end(problem)
    this.device = device
    this.mask = mask
    this.oxygen = oxygen
    this.retries = 0
    this.stopping = false
    await this.attempt()
  }
  async attempt() {
    const h = this.hooks, radio = new WebGatt(this.device)
    const s = this.active = new Session(radio, (title,detail) => {
      if (!this.stopping) h.state(title,detail)
    }, (packet,at) => h.sample(packet,at), (v,t) => h.battery(v,t))
    h.attempt(this.retries)
    let message = '', retry = false
    try {
      await s.connect()
      s.check()
      if (this.oxygen) {
        const reading = await s.measure()
        s.check()
        h.oxygen(reading)
        message = '戒指已确认本次血氧结果'
      } else await s.stream(this.mask)
    } catch (e) {
      if (!this.stopping) {
        message = e.message || '蓝牙连接失败'
        retry = !this.oxygen && !e.permanent && !e.auth
      }
    } finally {
      let clean = false
      try { clean = await s.close() } catch (_) {}
      radio.dispose()
      this.active = null
      if (retry && !this.stopping) {
        const seconds = [3,5,8,12][Math.min(3,this.retries++)]
        this.retry = setTimeout(() => { this.retry = null; this.attempt() }, seconds*1000)
        h.state('等待重连',message + '，' + seconds + ' 秒后重试')
      } else h.end(message || (clean ? '已断开连接，可重新开始采集' : '已断开，未收到完整停采确认'))
    }
  }
  stop() {
    this.stopping = true
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = null
      this.hooks.end('已暂停自动重连')
    } else if (this.active) {
      this.active.cancelled = true
      this.hooks.state('停止中','正在关闭传感器并断开连接')
    }
  }
}
