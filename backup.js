(() => {
  'use strict';

  const TABLE = 'dasha_shared_state';
  const BUCKET = 'dasha-assets';
  const MARK = '__SUPABASE_FILE__:';
  const DB = 'dasha_memories';

  const style = document.createElement('style');
  style.textContent = `
    #dasha-backup{position:fixed;z-index:99999;bottom:20px;left:10px;right:10px;
    display:flex;justify-content:center;gap:8px}
    #dasha-backup button{background:#172044;color:white;border:1px solid #e9c98f;
    border-radius:14px;padding:12px;font-size:13px;font-weight:bold}
  `;
  document.head.append(style);

  const bar = document.createElement('div');
  bar.id = 'dasha-backup';
  bar.innerHTML = `
    <button id="dasha-save">Скачать копию</button>
    <button id="dasha-restore">Восстановить копию</button>
    <input id="dasha-file" type="file" accept=".json,application/json" hidden>
  `;
  document.body.append(bar);

  const $ = id => document.getElementById(id);

  function getDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function getMemories() {
    const db = await getDB();
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('m').objectStore('m').getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }

  async function putMemories(rows) {
    const db = await getDB();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('m', 'readwrite');
        const store = tx.objectStore('m');
        const request = store.getAll();

        request.onsuccess = () => {
          const map = new Map(
            (request.result || []).map(x => [String(x.id), x])
          );
          (rows || []).forEach(x => map.set(String(x.id), x));
          map.forEach(x => store.put(x));
        };

        tx.oncomplete = resolve;
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  function getLocal() {
    const result = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const raw = localStorage.getItem(key);
      try {
        result[key] = {__dashaJson: true, value: JSON.parse(raw)};
      } catch {
        result[key] = {__dashaJson: false, value: raw};
      }
    }
    return result;
  }

  function setLocal(data) {
    Object.entries(data || {}).forEach(([key, value]) => {
      if (value && typeof value === 'object' &&
          Object.prototype.hasOwnProperty.call(value, '__dashaJson')) {
        localStorage.setItem(
          key,
          value.__dashaJson
            ? JSON.stringify(value.value)
            : String(value.value ?? '')
        );
      } else {
        localStorage.setItem(key, String(value));
      }
    });
  }

  async function convertImages(value, download) {
    if (typeof value === 'string') {
      if (download && /^https?:\/\//i.test(value)) {
        const response = await fetch(value);
        if (!response.ok) throw new Error('Не удалось получить фотографию.');
        const blob = await response.blob();
        if (!blob.type.startsWith('image/')) return value;

        return await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
      }
      return value;
    }

    if (Array.isArray(value)) {
      return Promise.all(value.map(x => convertImages(x, download)));
    }

    if (value && typeof value === 'object') {
      const result = {};
      for (const [key, item] of Object.entries(value)) {
        result[key] = await convertImages(item, download);
      }
      return result;
    }

    return value;
  }

  function getClient() {
    if (!window.__dashaBackupClient) {
      throw new Error('Не найдено подключение к облаку. Проверь настройку сайта.');
    }
    return window.__dashaBackupClient;
  }

  async function getCloud() {
    const {data, error} = await getClient()
      .from(TABLE)
      .select('payload')
      .eq('id', 'main')
      .maybeSingle();

    if (error) throw error;
    if (!data) return null;

    async function unpack(value) {
      if (typeof value === 'string' && value.startsWith(MARK)) {
        const path = value.slice(MARK.length);
        return getClient().storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
      }
      if (Array.isArray(value)) return Promise.all(value.map(unpack));
      if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = await unpack(v);
        return out;
      }
      return value;
    }

    return unpack(data.payload || {});
  }

  async function saveCloud(snapshot) {
    const uploaded = new Map();

    async function pack(value) {
      if (typeof value === 'string' && value.startsWith('data:image/')) {
        if (uploaded.has(value)) return MARK + uploaded.get(value);

        const blob = await (await fetch(value)).blob();
        if (blob.size > 50 * 1024 * 1024) {
          throw new Error('Фотография превышает лимит 50 МБ.');
        }

        const ext = blob.type.includes('png') ? 'png' :
          blob.type.includes('webp') ? 'webp' :
          blob.type.includes('gif') ? 'gif' : 'jpg';

        const path = 'shared/backup-' + Date.now() + '-' +
          Math.random().toString(36).slice(2) + '.' + ext;

        const {error} = await getClient().storage
          .from(BUCKET)
          .upload(path, blob, {contentType: blob.type, upsert: false});

        if (error) throw error;
        uploaded.set(value, path);
        return MARK + path;
      }

      if (Array.isArray(value)) return Promise.all(value.map(pack));

      if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = await pack(v);
        return out;
      }

      return value;
    }

    const payload = await pack(snapshot);
    const {error} = await getClient()
      .from(TABLE)
      .upsert({
        id: 'main',
        payload,
        updated_at: new Date().toISOString()
      }, {onConflict: 'id'});

    if (error) throw error;
  }

  $('dasha-save').onclick = async () => {
    const button = $('dasha-save');
    button.disabled = true;

    try {
      const local = getLocal();
      const memories = await getMemories();
      const cloud = await getCloud();

      const mergedLocal = {...local, ...(cloud?.local || {})};
      const map = new Map();
      memories.forEach(x => map.set(String(x.id), x));
      (cloud?.memories || []).forEach(x => map.set(String(x.id), x));

      const data = {
        local: mergedLocal,
        memories: [...map.values()]
      };

      const complete = await convertImages(data, true);

      const backup = {
        format: 'dasha-backup-v1',
        createdAt: new Date().toISOString(),
        data: complete
      };

      const blob = new Blob(
        [JSON.stringify(backup)],
        {type: 'application/json'}
      );

      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'Dasha-backup-' +
        new Date().toISOString().slice(0, 10) + '.json';
      link.click();

      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      alert('Копия подготовлена! Проверь папку «Загрузки» или приложение «Файлы».');
    } catch (error) {
      console.error(error);
      alert('Ошибка создания копии: ' + error.message);
    } finally {
      button.disabled = false;
    }
  };

  $('dasha-restore').onclick = () => $('dasha-file').click();

  $('dasha-file').onchange = async event => {
    const file = event.target.files[0];
    if (!file) return;

    if (!confirm(
      'Восстановить данные из этой копии? Текущие записи будут объединены с копией.'
    )) {
      event.target.value = '';
      return;
    }

    const button = $('dasha-restore');
    button.disabled = true;

    try {
      const backup = JSON.parse(await file.text());

      if (backup.format !== 'dasha-backup-v1' ||
          !backup.data?.local ||
          !Array.isArray(backup.data.memories)) {
        throw new Error('Файл не похож на резервную копию сайта.');
      }

      const currentLocal = getLocal();
      setLocal({...currentLocal, ...backup.data.local});

      const currentMemories = await getMemories();
      const map = new Map();
      currentMemories.forEach(x => map.set(String(x.id), x));
      backup.data.memories.forEach(x => map.set(String(x.id), x));

      await putMemories([...map.values()]);

      await saveCloud({
        local: getLocal(),
        memories: await getMemories()
      });

      alert('Восстановление завершено! Сайт сейчас перезагрузится.');
      location.reload();
    } catch (error) {
      console.error(error);
      alert('Ошибка восстановления: ' + error.message);
    } finally {
      button.disabled = false;
      event.target.value = '';
    }
  };
})();
