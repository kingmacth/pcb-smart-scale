const storeName = 'projects';
type SavedFile = { blob: Blob; name: string; lastModified: number };

async function withStore<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pcb-smart-scale-recovery', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error('备份存储正在被其他窗口使用'));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? Error('备份事务未完成'));
      transaction.onerror = () => reject(transaction.error ?? request.error ?? Error('备份存储失败'));
    });
  } finally {
    db.close();
  }
}

export async function storeCheckpoint(document: string, file: File): Promise<void> {
  if (!file.size) throw Error('编辑器返回了空的工程备份');
  const data: SavedFile = { blob: file, name: file.name, lastModified: file.lastModified };
  await withStore('readwrite', store => store.put(data, document));
  const stored = await getCheckpoint(document);
  if (!stored || stored.size !== file.size || stored.name !== file.name) throw Error('工程备份写入后核对失败');
}

export async function getCheckpoint(document: string): Promise<File | undefined> {
  const data: SavedFile | undefined = await withStore('readonly', store => store.get(document));
  return data && new File([data.blob], data.name, { type: data.blob.type, lastModified: data.lastModified });
}
