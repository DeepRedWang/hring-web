// Each file holds up to 10 minutes of raw samples. Small transactions keep
// recording independent of the chart and limit recent losses after a tab closes.
const header = 'received_unix_ms,kind,packet_seq,row_index,tag,green,infrared,red,x,y,z,spo2_percent,connection,estimated_bpm\n'
const segmentMs = 600000
export const csvRow = (wave, at, connection) => {
  if (wave.kind === 'spo2' || wave.kind === 'spo2_estimate' || wave.kind === 'pulse')
    return [at,wave.kind,'','','','','','','','','',wave.percent,connection,wave.bpm].join(',') + '\n'
  const prefix = [at,wave.kind,wave.seq].join(',') + ','
  const rows = wave.rows.map((r,i) => prefix + [i,wave.tag,
    ...(wave.kind === 'ppg' ? [...r,'','',''] : ['','','',...r]),'',connection,''].join(','))
  return rows.join('\n')+'\n'
}

const range = id => IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER])
function done(tx) {
  return new Promise((resolve,reject) => {
    tx.oncomplete = resolve
    tx.onabort = tx.onerror = () => reject(tx.error || Error('写入失败'))
  })
}

export class Archive {
  constructor(notify) {
    this.notify = notify
    this.db = null
    this.file = null
    this.buffer = []
    this.pending = Promise.resolve()
    this.failed = false
  }
  async open() {
    this.db = await new Promise((resolve,reject) => {
      const req = indexedDB.open('hring-bluefy-1',1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('records',{keyPath:'id'})
        req.result.createObjectStore('data')
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    this.db.onversionchange = () => { this.db.close(); this.fail() }
  }
  fail() {
    this.failed = true
    this.buffer.length = 0
    this.file = null
    this.notify('本机存储不可用或空间不足，当前仅显示波形。请检查存储权限和空间。')
  }
  append(wave,at,connection) {
    if (!this.db || this.failed) return
    if (this.file && (at - this.file.at >= segmentMs || at < this.file.last)) this.finish()
    if (!this.file) {
      this.file = {id:at+'-'+Math.random().toString(36).slice(2,10), at, last:at, n:0, ppg:0, acc:0, spo2:null}
      this.savedAt = at
    }
    const f = this.file
    if (wave.kind === 'spo2') f.spo2 = wave.percent
    else if (wave.kind === 'ppg' || wave.kind === 'acc') f[wave.kind] += wave.rows.length
    f.last = at
    this.buffer.push(csvRow(wave,at,connection))
    if (!f.n || at - this.savedAt >= 3000 || this.buffer.length >= 90) this.flush()
  }
  flush() {
    if (!this.buffer.length || !this.file) return this.pending
    const f = this.file
    const data = this.buffer.join('')
    this.buffer.length = 0
    this.savedAt = f.last
    try {
      const tx = this.db.transaction(['data','records'],'readwrite')
      tx.objectStore('data').put(data,[f.id,f.n++])
      tx.objectStore('records').put({...f})
      this.pending = done(tx).then(()=>this.notify('')).catch(()=>this.fail())
    } catch (_) { this.fail() }
    return this.pending
  }
  finish() {
    const pending = this.flush()
    this.file = null
    return pending
  }
  async list() {
    await this.flush()
    if (!this.db) return []
    const tx = this.db.transaction('records','readonly')
    const req = tx.objectStore('records').getAll()
    await done(tx)
    return req.result.sort((a,b)=>b.at-a.at)
  }
  async csv(id) {
    await this.flush()
    const tx = this.db.transaction('data','readonly')
    const req = tx.objectStore('data').getAll(range(id))
    await done(tx)
    if (!req.result.length) throw Error('文件已不存在')
    return new Blob(['\ufeff',header,...req.result],{type:'text/csv;charset=utf-8'})
  }
  async remove(id) {
    if (this.file?.id === id) throw Error('请先暂停采集')
    const tx = this.db.transaction(['records','data'],'readwrite')
    tx.objectStore('records').delete(id)
    tx.objectStore('data').delete(range(id))
    await done(tx)
  }
}
