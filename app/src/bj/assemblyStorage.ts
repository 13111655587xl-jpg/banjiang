import type { AssemblyDirection } from './assemblyTypes'
type StoredAsset = { id: string; blob: Blob; name: string; source: string }
type Draft = { document: unknown; assets: StoredAsset[]; reference: Blob | null; direction?: AssemblyDirection }
let pending: Promise<void> = Promise.resolve()
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('banjiang-community-v1', 1)
    let done = false
    const fail = (error: unknown) => { if (!done) { done = true; clearTimeout(timer); reject(error) } }
    const timer = window.setTimeout(() => fail(Error('草稿数据库打开超时')), 5000)
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains('drafts')) request.result.createObjectStore('drafts') }
    request.onerror = () => fail(request.error ?? Error('草稿数据库无法打开'))
    request.onblocked = () => fail(Error('草稿被其他窗口占用，请关闭旧窗口后再试'))
    request.onsuccess = () => { if (done) { request.result.close(); return }; done = true; clearTimeout(timer); request.result.onversionchange = () => request.result.close(); resolve(request.result) }
  })
}
async function transaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database()
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction
    try { tx = db.transaction('drafts', mode) } catch (error) { db.close(); reject(error); return }
    let result: T
    tx.oncomplete = () => { db.close(); resolve(result) }
    tx.onabort = () => { db.close(); reject(tx.error ?? Error('草稿操作已中止')) }
    tx.onerror = () => { /* request errors abort the transaction, handled by onabort */ }
    try { const request = action(tx.objectStore('drafts')); request.onsuccess = () => { result = request.result } } catch (error) { tx.abort(); db.close(); reject(error) }
  })
}
export function saveDraft(document: unknown, assets: StoredAsset[], reference: Blob | null, direction?: AssemblyDirection): Promise<void> {
  // Capture input now: changes to a later React state must not mutate a queued record.
  const record: Draft = { document: structuredClone(document), assets: assets.map(a => ({ id: a.id, blob: a.blob, name: a.name, source: a.source })), reference, direction: direction && { ...direction } }
  const current = pending.catch(() => undefined).then(async () => { await transaction('readwrite', store => store.put(record, 'current')) })
  pending = current; return current
}
export async function loadDraft(): Promise<Draft | null> {
  await pending.catch(() => undefined)
  return (await transaction<Draft | undefined>('readonly', store => store.get('current'))) ?? null
}
export async function clearDraft(): Promise<void> {
  const current = pending.catch(() => undefined).then(async () => { await transaction('readwrite', store => store.delete('current')) })
  pending = current; await current
}
