// Shared R99 library. Refresh with sync_bluefy.py.
import { NAME, SERVICE, COMMAND, STREAM, encode, optics, Frames, decodeWave, OxygenTest } from './protocol.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const same = (a, b) => a.length === b.length && b.every((v, i) => v === a[i])
const lower = s => (s || '').toLowerCase()
const BATTERY_INTERVAL = 60000
const isInfo = data => data.length >= 6 && same(data.slice(0, 4), [163, 0, 1, 0])

function stopError(message) {
  return Object.assign(new Error(message), { permanent: true })
}

function call(api, method, options = {}, ms = 5500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(method + ' 超时')), ms)
    const finish = fn => value => { clearTimeout(timer); fn(value) }
    const fail = finish(err => {
      if (err.errCode === -1 && method === 'createBLEConnection') return resolve()
      if (err.state === 3 || [103, 104].includes(err.errCode) || /auth deny|auth denied|authorize|privacy/i.test(err.errMsg || '')) {
        reject(Object.assign(stopError('请在系统设置中允许浏览器访问蓝牙'), { auth: true }))
      } else if (err.errCode === 10001) {
        reject(stopError('蓝牙不可用，请在手机设置开启蓝牙后重试'))
      } else {
        reject(new Error(err.errMsg || method + ' 失败'))
      }
    })
    try { api[method](Object.assign({}, options, { success: finish(resolve), fail })) }
    catch (err) { clearTimeout(timer); reject(err) }
  })
}

// Each attempt owns its listeners, frame assemblers, and one serialized command queue.
class Session {
  constructor(api, state, samples, battery = () => {}) {
    this.api = api
    this.state = state
    this.samples = samples
    this.battery = battery
    this.parsers = { [COMMAND]: new Frames(), [STREAM]: new Frames() }
    this.ids = {}
    this.active = []
    this.last = {}
    this.found = event => {
      for (const d of (event.devices || [])) {
        if ([d.localName, d.name].some(n => /^R99(?:\s+[0-9A-F]{4})?$/i.test((n || '').trim())) && d.deviceId) {
          if (!this.target) this.target = d
        }
      }
    }
    this.changed = event => {
      if (this.deviceId === event.deviceId && !event.connected) {
        this.connected = false
        this.lost = true
        if (this.pending) this.pending.fail(new Error('连接已中断'))
      }
    }
    this.received = event => {
      if (this.deviceId !== event.deviceId || lower(event.serviceId) !== SERVICE) return
      const id = lower(event.characteristicId)
      const parser = this.parsers[id]
      if (!parser) return
      const now = Date.now()
      for (const { op, data } of parser.feed(event.value)) {
        if (id === COMMAND && this.pending && this.pending.op === op) this.pending.ack(data)
        if (this.ending || this.cancelled) continue
        if (this.test) this.test.feed(id, op, data, now)
        // AppECGPPGStatus contains ECG status first and optical status second.
        // Ignore stale reports when the optical upload is not running.
        if (id === COMMAND && op === 0x0314 && data.length >= 2 && data[1] <= 2 &&
            !this.test && this.active.includes('ppg')) {
          this.opticalStatus = data[1]
        }
        if (id !== STREAM || this.test || (op !== 0x060f && op !== 0x0608)) continue
        const wave = decodeWave(op, data)
        if (!wave || !this.active.includes(wave.kind)) continue
        if (wave.kind === 'ppg') this.opticalStatus = null
        this.last[wave.kind] = now
        this.samples(wave, now)
      }
    }
  }

  check() {
    if (this.cancelled) throw new Error('已暂停')
    if (this.lost) throw new Error('蓝牙连接中断')
  }

  async delay(ms) {
    const end = Date.now() + ms
    do {
      this.check()
      await wait(Math.min(150, end - Date.now()))
    } while (Date.now() < end)
    this.check()
  }

  async connect() {
    const api = this.api
    this.state('搜索中', '正在查找 ' + NAME + '，请先断开其他连接')
    await call(api, 'openBluetoothAdapter', { mode: 'central' }, 30000)
    this.open = true
    this.check()
    api.onBluetoothDeviceFound(this.found)
    api.onBLEConnectionStateChange(this.changed)
    api.onBLECharacteristicValueChange(this.received)
    await call(api, 'startBluetoothDevicesDiscovery', { allowDuplicatesKey: false, interval: 0 })
    this.scanning = true
    const deadline = Date.now() + 14000
    while (!this.target && Date.now() < deadline) await this.delay(150)
    if (!this.target) throw new Error('未发现戒指，请靠近手机并断开其他设备')
    await call(api, 'stopBluetoothDevicesDiscovery')
    this.scanning = false
    this.check()
    this.deviceId = this.target.deviceId
    const base = { deviceId: this.deviceId }
    this.state('连接中', '已找到 ' + NAME + '，正在核对蓝牙服务', { rssi: this.target.RSSI })
    await call(api, 'createBLEConnection', { ...base, timeout: 12000 }, 14500)
    this.connected = true
    this.check()
    const { services } = await call(api, 'getBLEDeviceServices', base)
    const service = services.find(s => lower(s.uuid) === SERVICE)
    if (!service) throw stopError('未找到匹配的玉成服务')
    base.serviceId = service.uuid
    const { characteristics } = await call(api, 'getBLEDeviceCharacteristics', base)
    for (const uuid of [COMMAND, STREAM]) {
      this.check()
      const c = characteristics.find(item => lower(item.uuid) === uuid)
      if (!c || (uuid === COMMAND && !c.properties.write)) throw stopError('未找到匹配的读写特征')
      this.ids[uuid] = { ...base, characteristicId: c.uuid }
      await call(api, 'notifyBLECharacteristicValueChange', { ...this.ids[uuid], state: true, type: 'indication' })
    }
    await this.delay(220)
    this.state('核对中', '正在核对型号与固件')
    const info = await this.command(0x0200, [71, 67])
    const model = await this.command(0x0203, [71, 80])
    if (String.fromCharCode(...model).replace(/\0+$/, '') !== 'YC162R99' ||
        !isInfo(info)) {
      throw stopError('型号或固件与已验证的 YC162R99 0.01 不符，已停止')
    }
    let current = info
    this.showBattery(current)
    while (current[4] === 2 || current[4] === 3) {
      this.state('充电中', '请从充电座取下并戴好戒指')
      await this.delay(4000)
      current = await this.command(0x0200, [71, 67])
      if (!isInfo(current)) throw new Error('无法确认充电状态')
      this.showBattery(current)
    }
    this.state('已连接', '已确认 YC162R99 · 固件 0.01')
  }

  showBattery(data) {
    const now = Date.now()
    this.nextBattery = now + BATTERY_INTERVAL
    if (this.cancelled || this.ending || this.lost) return
    if (data && isInfo(data) && data[5] <= 100) this.battery(data[5], now)
    else this.battery(null, now)
  }

  async refreshBattery(now) {
    // Poll only on a healthy streaming link. Reuse the serialized command path,
    // never a concurrent timer or an extra BLE connection.
    if (now < this.nextBattery || !this.connected || this.pending || this.cancelled ||
        this.ending || this.test || !this.last.ppg || !this.last.acc ||
        now - Math.min(this.last.ppg, this.last.acc) > 1500) return
    const info = await this.command(0x0200, [71, 67]).catch(() => null)
    this.showBattery(info)
  }

  async command(op, payload) {
    if (!this.ending) this.check()
    if (!this.connected || this.pending) throw new Error('蓝牙连接不可用')
    const value = encode(op, payload)
    const poll = op === 0x0200 && this.active.length > 0
    const timeout = this.ending ? 1200 : poll ? 1800 : 4500
    let timer
    const response = new Promise((ack, fail) => {
      this.pending = { op, ack, fail }
      timer = setTimeout(() => fail(new Error(op.toString(16) + ' 未应答')), timeout)
    })
    try {
      // A 22-byte optical command must remain a single validated frame.
      const write = call(this.api, 'writeBLECharacteristicValue', {
        ...this.ids[COMMAND], value, writeType: 'write'
      }, timeout)
      const [, data] = await Promise.all([write, response])
      return data
    } catch (err) {
      // A missing reply to a read-only battery query does not change stream state.
      if (!poll) this.uncertain = true
      if (op === 0x03f9 && !this.lost && !err.auth && !err.permanent)
        throw new Error('光学配置未确认，请检查蓝牙是否支持 22 字节写入')
      throw err
    } finally {
      clearTimeout(timer)
      this.pending = null
    }
  }

  async rate(channel) {
    const read = async () => {
      const data = await this.command(0x030a, [channel])
      if (data.length !== 5 || data[4] !== channel) throw new Error('无法确认原采样率')
      return new DataView(data.buffer, data.byteOffset).getUint32(0, true)
    }
    const original = await read()
    if (original === 10000) return
    if (!(channel === 0 ? [1000, 5000] : [1250]).includes(original)) {
      throw stopError('采样率超出验证范围，未改写')
    }
    const ack = await this.command(0x03f8, [channel, 0x10, 0x27, 0, 0])
    await this.delay(350)
    if (!same(ack, [0, channel])) throw new Error('100 Hz 设置未获确认')
    const actual = await read()
    if (actual === original) {
      // Some settings take longer than the first readback delay. Verify
      // again without sending another configuration command.
      await this.delay(1200)
      const confirmed = await read()
      if (confirmed === 10000) return
      if (channel === 2 && confirmed === 1250) throw Object.assign(new Error('三轴仍为 12.5 Hz'), { accReadback: 12.5 })
    }
    if (actual !== 10000) throw new Error('100 Hz 设置未获确认')
  }

  async setOptics(mask) {
    const payload = optics(mask)
    const ack = await this.command(0x03f9, payload)
    if (!same(ack, [0, ...payload])) throw new Error('光学通道未获完整确认')
  }

  async begin(kind) {
    if (kind === 'ppg') this.opticalStatus = null
    this.active.push(kind)
    const ack = await this.command(0x030b, [2, kind === 'ppg' ? 4 : 2])
    if (!same(ack, [0])) {
      const error = new Error('戒指拒绝开启 ' + kind.toUpperCase())
      error.startRefused = ack.length === 1
      throw error
    }
  }

  async stream(mask, shouldSwitch = () => false) {
    this.state('配置中', '正在回读 PPG 和三轴采样率')
    await this.rate(2)
    await this.rate(0)
    this.restore = mask === 7
    await this.setOptics(mask)
    await this.delay(600)
    if (shouldSwitch()) return
    await this.begin('ppg')
    this.state('等待数据', '已确认 100 Hz 设置，等待光学首包')
    const start = Date.now()
    while (!this.last.ppg) {
      if (shouldSwitch()) return
      if (Date.now() - start > 12000) throw new Error('未收到光学首包')
      await this.delay(100)
    }
    if (mask === 7) {
      this.state('采集中', '三色 PPG 已到达，连续出数 10 秒后开启三轴')
      let first = this.last.ppg
      while (this.last.ppg - first < 10000) {
        if (shouldSwitch()) return
        if (Date.now() - this.last.ppg >= 8000) {
          if (!(this.opticalStatus > 0) && this.powerState === 1 && this.motionWhileLow) {
            await this.motionWhileLow()
            if (shouldSwitch()) return
            first = this.last.ppg
            continue
          }
          if (!(this.opticalStatus > 0 && this.waitForSensor)) throw new Error('三色 PPG 停包，可直接切换双色')
          if (!await this.waitForSensor(this.opticalStatus)) return
          await this.begin('ppg')
          if (shouldSwitch()) return
          first = this.last.ppg
          this.state('采集中', '三色 PPG 已恢复，连续出数 10 秒后开启三轴')
        }
        await this.delay(200)
      }
    }
    if (shouldSwitch()) return
    await this.begin('acc')
    await this.watchBoth(shouldSwitch)
  }

  async watchBoth(shouldSwitch) {
    const joined = Date.now()
    this.state('采集中', '等待三轴首包')
    let both = false
    while (true) {
      await this.delay(350)
      if (shouldSwitch()) return
      const now = Date.now()
      if (this.last.acc && !both) {
        both = true
        this.state('采集中', '光学与三轴均已收到数据')
      }
      if (now - Math.max(this.last.ppg, this.last.acc || joined) > 8000 ||
          now - this.last.ppg > 12000 || now - (this.last.acc || joined) > 12000) {
        await this.onStall(now)
        continue
      }
      if (both && now >= this.nextBattery) await this.refreshBattery(now)
    }
  }

  async onStall() {
    throw new Error('数据停包')
  }

  async measure() {
    this.test = new OxygenTest()
    const ack = await this.command(0x032f, [1, 2])
    if (!same(ack, [0])) throw new Error('戒指未确认启动血氧测量')
    this.state('测量中', '请戴稳并保持手部静止，等待戒指确认结果')
    const end = Date.now() + 90000
    while (!this.test.done) {
      if (Date.now() > end) throw new Error('血氧测量超时')
      await this.delay(180)
    }
    if (!this.test.result) throw new Error('本次血氧测量未获得有效结果')
    return this.test.result
  }

  async close() {
    this.ending = true
    const api = this.api
    if (!this.open) return
    if (this.scanning) await call(api, 'stopBluetoothDevicesDiscovery', {}, 1200).catch(() => {})
    let clean = true
    if (this.connected && !this.uncertain) {
      try {
        if (this.test && !this.test.done) {
          if (!same(await this.command(0x032f, [0, 2]), [0])) clean = false
        }
        for (const kind of this.active.reverse()) {
          if (!same(await this.command(0x030b, [0, kind === 'ppg' ? 4 : 2]), [0])) clean = false
        }
        if (this.restore) await this.setOptics(5)
      } catch (_) { clean = false }
    } else if (this.active.length || this.restore || this.test) clean = false
    if (this.deviceId) await call(api, 'closeBLEConnection', { deviceId: this.deviceId }, 2000).catch(() => { clean = false })
    api.offBluetoothDeviceFound(this.found)
    api.offBLEConnectionStateChange(this.changed)
    api.offBLECharacteristicValueChange(this.received)
    await call(api, 'closeBluetoothAdapter', {}, 2000).catch(() => {})
    return clean
  }
}

export { Session, isInfo }
