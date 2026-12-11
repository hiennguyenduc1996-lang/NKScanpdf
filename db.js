// Thư viện tài liệu (giống OpenScan): mỗi tài liệu có nhiều trang.
// Mỗi trang giữ ẢNH GỐC từ camera + 4 góc cắt, nên luôn sửa lại góc / đổi bộ lọc được.
//   docs : { id, name, created, updated, card, filter, order:[pageId...] }
//   pages: { id, docId, orig:Blob, ow, oh, quad:[8]|null, autoQuad, rotation:0..3,
//            filter:null|id (null = theo tài liệu), needsCheck, view:Blob, viewKey }
const DB = (() => {
  let dbp = null;
  function open() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open('nkscan', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore('docs', { keyPath: 'id' });
          db.createObjectStore('pages', { keyPath: 'id' }).createIndex('docId', 'docId');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbp;
  }
  async function tx(stores, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      const r = fn(...[].concat(stores).map((s) => t.objectStore(s)));
      t.oncomplete = () => resolve(r && r.result !== undefined ? r.result : r);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  const api = {
    uid,
    docs: () => tx('docs', 'readonly', (s) => s.getAll()),
    doc: (id) => tx('docs', 'readonly', (s) => s.get(id)),
    putDoc: (d) => tx('docs', 'readwrite', (s) => s.put(d)),
    page: (id) => tx('pages', 'readonly', (s) => s.get(id)),
    putPage: (p) => tx('pages', 'readwrite', (s) => s.put(p)),
    pagesOf: async (doc) => {
      const list = await tx('pages', 'readonly', (s) => s.index('docId').getAll(doc.id));
      const pos = new Map((doc.order || []).map((id, i) => [id, i]));
      return list.sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9));
    },
    delPage: (id) => tx('pages', 'readwrite', (s) => s.delete(id)),
    delDoc: async (doc) => {
      const pages = await api.pagesOf(doc);
      await tx(['docs', 'pages'], 'readwrite', (d, p) => { d.delete(doc.id); pages.forEach((x) => p.delete(x.id)); });
    },
  };

  // Chuyển các trang của bản cũ (≤ v14, kho 'scan-doc') thành 1 tài liệu trong thư viện — chỉ làm 1 lần.
  api.migrateOld = async () => {
    if (localStorage.getItem('nk.migrated') === '1') return null;
    let old = [];
    try {
      old = await new Promise((resolve) => {
        const req = indexedDB.open('scan-doc');
        req.onupgradeneeded = () => { req.transaction.abort(); resolve([]); };
        req.onerror = () => resolve([]);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('pages')) { db.close(); resolve([]); return; }
          const g = db.transaction('pages', 'readonly').objectStore('pages').getAll();
          g.onsuccess = () => { db.close(); resolve(g.result || []); };
          g.onerror = () => { db.close(); resolve([]); };
        };
      });
    } catch (e) { old = []; }
    old = old.filter((p) => p.out || p.src).sort((a, b) => a.order - b.order);
    let doc = null;
    if (old.length) {
      const now = Date.now();
      doc = { id: uid(), name: localStorage.getItem('docName') || 'Tài liệu cũ', created: now, updated: now, card: old.every((p) => p.card), filter: 'original', order: [] };
      for (const p of old) {
        const blob = p.out || p.src;
        let ow = p.w, oh = p.h;
        if (!ow || !oh) { try { const bm = await createImageBitmap(blob); ow = bm.width; oh = bm.height; bm.close(); } catch (e) { continue; } }
        const id = uid();
        doc.order.push(id);
        // ảnh đã cắt sẵn ở bản cũ -> giữ nguyên (không cắt, không lọc thêm)
        await api.putPage({ id, docId: doc.id, orig: blob, ow, oh, quad: null, autoQuad: null, rotation: 0, filter: 'original', needsCheck: false, card: !!p.card });
      }
      if (doc.order.length) await api.putDoc(doc); else doc = null;
    }
    localStorage.setItem('nk.migrated', '1');
    return doc;
  };
  return api;
})();
