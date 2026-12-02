/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Original Author: ch126
 * Douyin: 20989472016
 * https://github.com/ch126/llm-tank-arena
 * Additional attribution terms under GPL-3.0 Section 7(b): see ADDITIONAL_TERMS.md.
 */
(() => {
  'use strict';
  const KEY = 'tt-local-ai-v1';
  const records = new Map();
  const localIds = new Set();
  const startupErrors = [];

  // This is a registration adapter, not a sandbox. Import only trusted JS files.
  function install(filename, source, priorIds = []) {
    const pending = new Map();
    const api = Object.create(TT);
    api.registerAI = (name, spec) => {
      if (typeof name !== 'string' || !name.trim() || name === 'human' || ['__proto__', 'constructor', 'prototype'].includes(name) || !spec || typeof spec.act !== 'function') {
        throw new Error('需要 TT.registerAI(name, { act(obs, state) { … } })');
      }
      if (pending.has(name)) throw new Error('文件内注册名重复：' + name);
      pending.set(name, spec);
    };
    new Function('TT', '"use strict";\n' + source)(api);
    if (!pending.size) throw new Error('文件没有注册 AI');
    const ids = [];
    for (const [name, spec] of pending) {
      let id = name, suffix = 1;
      while (Object.prototype.hasOwnProperty.call(TT.CONTROLLERS, id) && !priorIds.includes(id)) {
        id = name + '（本地' + (suffix === 1 ? '' : ' ' + suffix) + '）'; suffix++;
      }
      TT.registerAI(id, spec); localIds.add(id); ids.push(id);
    }
    for (const id of priorIds) if (!ids.includes(id)) { delete TT.CONTROLLERS[id]; localIds.delete(id); }
    records.set(filename, { filename, source, ids });
    return ids;
  }

  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '[]');
    if (!Array.isArray(saved)) throw new Error('本地记录格式错误');
    for (const record of saved) {
      try {
        if (typeof record.filename !== 'string' || typeof record.source !== 'string') throw new Error('无效记录');
        install(record.filename, record.source);
      } catch (error) { startupErrors.push(`${record.filename || '本地 AI'}：${error.message}`); }
    }
  } catch (error) { startupErrors.push('无法恢复本地 AI：' + error.message); }

  const slot = document.getElementById('ai-import-slot');
  const isVersus = !!document.getElementById('setup');
  const slotPopover = !!(slot && slot.dataset.mode === 'popover');
  const embedded = !!slot && !slotPopover;

  const style = document.createElement('style');
  style.textContent = `
    #ai-import-wrap {
      position: fixed;
      z-index: 20;
      font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif;
      font-size: 13px;
      line-height: 1.5;
      color: #1f2937;
    }
    #ai-import-wrap.in-slot {
      position: relative;
      width: 100%;
      height: 36px;
    }
    #ai-import-wrap.hidden { display: none; }
    #ai-import-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      width: 100%;
      height: 100%;
      padding: 0 10px;
      border-radius: 6px;
      border: 1.5px solid #444;
      background: #fff;
      color: #222;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      box-sizing: border-box;
      transition: background .15s, border-color .15s, color .15s;
      white-space: nowrap;
    }
    #ai-import-wrap.menu-mode #ai-import-btn {
      border-radius: 10px;
      border: 1.5px solid #2e7d32;
      background: #f3faf4;
      color: #1f5f23;
    }
    #ai-import-wrap.menu-mode #ai-import-btn:hover { background: #e3f3e6; border-color: #1f5f23; }
    #ai-import-btn:hover { background: #f3f4f6; border-color: #111; }
    #ai-import-badge {
      display: none;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 5px;
      border-radius: 999px;
      background: #2e7d32;
      color: #fff;
      font-size: 11px;
      font-weight: 700;
    }
    #ai-import-badge.show { display: inline-flex; }
    #ai-import-pop {
      display: none;
      position: fixed;
      z-index: 25;
      width: min(340px, calc(100vw - 24px));
      max-height: calc(100dvh - 80px);
      overflow-y: auto;
      padding: 12px 14px;
      background: #fff;
      color: #1f2937;
      border: 1px solid #cbd5e1;
      border-radius: 12px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
      box-sizing: border-box;
    }
    #ai-import-pop.open { display: block; }

    #ai-import-embedded {
      border: 1px solid #e5e7eb;
      background: #fafafa;
      border-radius: 10px;
      padding: 8px 12px;
      font-size: 13px;
      line-height: 1.5;
      color: #1f2937;
    }
    #ai-import-embedded summary {
      cursor: pointer;
      font-weight: 600;
      font-size: 13px;
      color: #374151;
      display: flex;
      align-items: center;
      justify-content: space-between;
      list-style: none;
      user-select: none;
    }
    #ai-import-embedded summary::-webkit-details-marker { display: none; }
    #ai-import-embedded summary .ai-emb-right {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 500;
      color: #6b7280;
    }
    #ai-import-embedded .ai-body { margin-top: 10px; }

    .ai-dropzone {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      width: 100%;
      padding: 12px 10px;
      border: 1.5px dashed #cbd5e1;
      border-radius: 8px;
      background: #f8fafc;
      color: #334155;
      font: inherit;
      font-size: 12.5px;
      cursor: pointer;
      transition: border-color .15s, background .15s;
      box-sizing: border-box;
      text-align: center;
    }
    .ai-dropzone:hover { border-color: #2e7d32; background: #f0fdf4; color: #166534; }
    .ai-dropzone small { color: #64748b; font-size: 11px; }
    .ai-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 8px;
    }
    .ai-actions .ai-note { font-size: 11px; color: #6b7280; }
    .ai-clear-btn {
      border: 1px solid #e5e7eb;
      background: #fff;
      color: #b91c1c;
      border-radius: 6px;
      padding: 3px 9px;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .ai-clear-btn:hover:not(:disabled) { background: #fef2f2; border-color: #fca5a5; }
    .ai-clear-btn:disabled { opacity: 0.4; cursor: default; color: #9ca3af; }
    .ai-files {
      margin: 8px 0 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .ai-files li {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 8px;
      background: #f3f4f6;
      border-radius: 6px;
      font-size: 12px;
    }
    .ai-files .ai-fname {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .ai-files .ai-rm {
      border: 0;
      background: transparent;
      color: #6b7280;
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      padding: 2px 4px;
      border-radius: 4px;
      flex: none;
    }
    .ai-files .ai-rm:hover { background: #e5e7eb; color: #111827; }
    #ai-import-status {
      margin: 8px 0 0;
      font-size: 11.5px;
      color: #4b5563;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 110px;
      overflow-y: auto;
    }
    #ai-import-seats {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid #e5e7eb;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    #ai-import-seats:empty { display: none; }
    #ai-import-seats p { margin: 0 0 2px; font-size: 11.5px; color: #6b7280; }
    #ai-import-seats label { display: flex; align-items: center; gap: 8px; font-size: 12.5px; }
    #ai-import-seats select {
      flex: 1;
      min-width: 0;
      font: inherit;
      font-size: 12.5px;
      padding: 3px 6px;
      border: 1px solid #d1d5db;
      border-radius: 6px;
      background: #fff;
    }
    #ai-drop {
      position: fixed;
      inset: 0;
      z-index: 30;
      display: none;
      place-items: center;
      padding: 20px;
      text-align: center;
      background: rgba(16, 43, 70, 0.86);
      color: #fff;
      font: 600 clamp(18px, 3vw, 24px)/1.4 -apple-system, "PingFang SC", system-ui, sans-serif;
      pointer-events: none;
      border: 5px dashed #7dd3fc;
      box-sizing: border-box;
    }
  `;
  document.head.append(style);

  const bodyHTML = `
    <button type="button" class="ai-dropzone" id="ai-import-pick">
      <span>点击选择或拖入 .js 文件</span>
      <small>支持多选 · 仅保存在当前浏览器 · 单文件 ≤ 2 MB</small>
    </button>
    <input type="file" accept=".js" multiple hidden>
    <ul class="ai-files" id="ai-import-files"></ul>
    <div class="ai-actions">
      <span class="ai-note">请仅导入可信代码</span>
      <button type="button" class="ai-clear-btn" id="ai-import-clear">清除全部</button>
    </div>
    <p id="ai-import-status" role="status" aria-live="polite"></p>
    <div id="ai-import-seats"></div>
  `;

  let container, toggleBtn, badge, pop, embeddedDetails, embCount;
  if (embedded) {
    embeddedDetails = document.createElement('details');
    embeddedDetails.id = 'ai-import-embedded';
    embeddedDetails.innerHTML = `
      <summary>
        <span>＋ 导入本地 AI</span>
        <span class="ai-emb-right"><span id="ai-emb-count">拖入或点击展开</span> ▾</span>
      </summary>
      <div class="ai-body">${bodyHTML}</div>
    `;
    slot.append(embeddedDetails);
    container = embeddedDetails;
    embCount = embeddedDetails.querySelector('#ai-emb-count');
  } else {
    container = document.createElement('div');
    container.id = 'ai-import-wrap';
    if (slotPopover) container.classList.add('in-slot');
    container.innerHTML = `
      <button type="button" id="ai-import-btn" aria-expanded="false">
        <span>＋ 导入本地 AI</span>
        <span id="ai-import-badge"></span>
      </button>
      <div id="ai-import-pop">${bodyHTML}</div>
    `;
    (slotPopover ? slot : document.body).append(container);
    toggleBtn = container.querySelector('#ai-import-btn');
    badge = container.querySelector('#ai-import-badge');
    pop = container.querySelector('#ai-import-pop');
  }

  const overlay = document.createElement('div');
  overlay.id = 'ai-drop';
  overlay.textContent = '松开以导入本地 AI · 支持多个 .js 文件';
  document.body.append(overlay);

  const input = container.querySelector('input[type="file"]');
  const status = container.querySelector('#ai-import-status');
  const seats = container.querySelector('#ai-import-seats');
  const fileList = container.querySelector('#ai-import-files');
  const clearBtn = container.querySelector('#ai-import-clear');

  function setOpen(open) {
    if (embedded) {
      embeddedDetails.open = open;
    } else {
      pop.classList.toggle('open', open);
      toggleBtn.setAttribute('aria-expanded', String(open));
      if (open) positionAnchor();
    }
    if (open) refresh();
  }
  function isOpen() {
    return embedded ? embeddedDetails.open : pop.classList.contains('open');
  }

  function positionAnchor() {
    if (embedded) return;
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    if (slotPopover) {
      const r = toggleBtn.getBoundingClientRect();
      if (!r.width && !r.height) return;
      const popW = Math.min(340, vw - 24);
      const popLeft = Math.max(12, Math.min(vw - popW - 12, r.right - popW));
      const popBottom = Math.max(12, vh - r.top + 8);
      pop.style.left = Math.round(popLeft) + 'px';
      pop.style.bottom = Math.round(popBottom) + 'px';
      pop.style.top = 'auto';
      pop.style.maxHeight = Math.max(180, Math.round(r.top - 20)) + 'px';
      return;
    }
    const scr = TT.G.screen;
    const box = scr === 'controls' ? TT.CONTROLS_IMPORT_BOX : null;
    if (!box) {
      container.classList.add('hidden');
      setOpen(false);
      return;
    }
    container.classList.remove('hidden');

    const canvas = document.getElementById('game');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width / TT.CANVAS_W;
    const scaleY = rect.height / TT.VH;
    const ms = TT.MENU_S || 1;
    const left = rect.left + (TT.MENU_OX + box.x * ms) * scaleX;
    const top = rect.top + (TT.MENU_OY + box.y * ms) * scaleY;
    const width = box.w * ms * scaleX;
    const height = box.h * ms * scaleY;

    container.style.left = Math.round(left) + 'px';
    container.style.top = Math.round(top) + 'px';
    container.style.width = Math.round(width) + 'px';
    container.style.height = Math.round(height) + 'px';
    toggleBtn.style.fontSize = Math.max(11, Math.min(18, Math.round((scr === 'menu' ? 16 : 12.5) * ms * scaleY))) + 'px';

    // Position the popover cleanly above the button, clamped inside viewport.
    const popW = Math.min(340, vw - 24);
    const popLeft = Math.max(12, Math.min(vw - popW - 12, left + width - popW));
    const popBottom = Math.max(12, vh - top + 8);
    pop.style.left = Math.round(popLeft) + 'px';
    pop.style.bottom = Math.round(popBottom) + 'px';
    pop.style.top = 'auto';
    pop.style.maxHeight = Math.max(180, Math.round(top - 20)) + 'px';
  }

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify([...records.values()].map(({ filename, source }) => ({ filename, source }))));
      return '';
    } catch (_) {
      return '\n浏览器存储不可用或已满：本次可用，刷新后可能丢失。';
    }
  }

  function removeOne(filename) {
    const rec = records.get(filename);
    if (!rec) return;
    for (const id of rec.ids) {
      delete TT.CONTROLLERS[id];
      localIds.delete(id);
    }
    records.delete(filename);
    for (let id = 1; id <= TT.MAX_PLAYERS; id++) {
      if (!TT.CONTROLLERS[TT.G.controllers[id]] && TT.G.controllers[id] !== 'human') {
        TT.setController(id, 'human');
      }
    }
    const err = save();
    status.textContent = `已移除 ${filename}。${err}`;
    refresh();
    if (!isVersus) TT.render();
  }

  function refresh() {
    const count = records.size;
    clearBtn.disabled = count === 0;
    if (embedded) {
      embCount.textContent = count ? `已导入 ${count} 个` : '拖入或点击展开';
    } else {
      badge.textContent = String(count);
      badge.classList.toggle('show', count > 0);
    }

    fileList.replaceChildren();
    for (const rec of records.values()) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.className = 'ai-fname';
      span.title = `${rec.filename} → ${rec.ids.join('、')}`;
      span.textContent = `${rec.filename} → ${rec.ids.join('、')}`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'ai-rm';
      rm.title = `移除 ${rec.filename}`;
      rm.textContent = '×';
      rm.onclick = () => { queue = queue.then(() => removeOne(rec.filename)); };
      li.append(span, rm);
      fileList.append(li);
    }

    seats.replaceChildren();
    if (isVersus) {
      window.dispatchEvent(new Event('tt-ai-imported'));
      return;
    }
    positionAnchor();
    if (!count || TT.G.screen !== 'controls') return;
    const hint = document.createElement('p');
    hint.textContent = '快速分配座位（也可直接点游戏内下拉框）：';
    seats.append(hint);
    for (let id = 1; id <= Math.max(2, TT.G.mode); id++) {
      const label = document.createElement('label');
      label.append(`${id} 号位`);
      const select = document.createElement('select');
      const names = TT.G.mode === 1
        ? (id === 1 ? ['human'] : TT.contestants().filter(n => n !== 'chaser'))
        : [...(id <= 4 ? ['human'] : []), ...TT.contestants()];
      for (const name of names) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name === 'human' ? '人（键盘）' : TT.aiLabel(name);
        select.append(option);
      }
      select.value = TT.G.controllers[id];
      select.onchange = () => { TT.setController(id, select.value); TT.G.ready[id] = select.value !== 'human'; TT.render(); };
      label.append(select);
      seats.append(label);
    }
  }

  let queue = Promise.resolve();
  async function importFiles(files) {
    const messages = [];
    for (const file of files) {
      try {
        if (!/\.js$/i.test(file.name)) throw new Error('请选择 .js 文件');
        if (file.size > 2 * 1024 * 1024) throw new Error('文件超过 2 MB');
        const ids = install(file.name, await file.text(), records.get(file.name)?.ids || []);
        messages.push(`${file.name} → ${ids.join('、')}`);
      } catch (error) {
        messages.push(`${file.name}：导入失败，${error.message}`);
      }
    }
    status.textContent = messages.join('\n') + save() + '\n在对战设置中选择；正在进行的对局从下局生效。';
    setOpen(true);
    refresh();
  }
  const enqueue = files => { queue = queue.then(() => importFiles(files)).catch(error => { status.textContent = error.message; }); };

  container.querySelector('#ai-import-pick').onclick = () => input.click();
  input.onchange = () => { enqueue([...input.files]); input.value = ''; };
  clearBtn.onclick = () => {
    queue = queue.then(() => {
      try { localStorage.removeItem(KEY); } catch (_) { status.textContent = '无法清除浏览器存储，请在浏览器设置中清除此站点数据。'; return; }
      for (const id of localIds) delete TT.CONTROLLERS[id];
      records.clear(); localIds.clear();
      for (let id = 1; id <= TT.MAX_PLAYERS; id++) if (!TT.CONTROLLERS[TT.G.controllers[id]] && TT.G.controllers[id] !== 'human') TT.setController(id, 'human');
      TT.goMenu(); status.textContent = '已清除本地 AI，并返回菜单。'; refresh();
    });
  };

  if (!embedded) {
    toggleBtn.onclick = e => { e.stopPropagation(); setOpen(!isOpen()); };
    document.addEventListener('click', e => { if (isOpen() && !container.contains(e.target)) setOpen(false); });
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); e.preventDefault(); setOpen(false); }
    }, true);
    window.addEventListener('tt-layout', positionAnchor);
    window.addEventListener('resize', positionAnchor);
  } else {
    embeddedDetails.addEventListener('toggle', refresh);
  }

  // Prevent file drops from navigating away from the game.
  window.addEventListener('dragover', e => {
    if ([...e.dataTransfer.types].includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      overlay.style.display = 'grid';
    }
  });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) overlay.style.display = 'none'; });
  window.addEventListener('drop', e => {
    e.preventDefault();
    overlay.style.display = 'none';
    if (e.dataTransfer.files.length) enqueue([...e.dataTransfer.files]);
  });

  container.addEventListener('keydown', e => e.stopPropagation());
  container.addEventListener('keyup', e => e.stopPropagation());
  window.addEventListener('load', () => { refresh(); positionAnchor(); });
  window.addEventListener('storage', e => { if (e.key === KEY) status.textContent = '其他页面已更新本地 AI，刷新此页即可同步。'; });

  let previousScreen, previousPaused;
  setInterval(() => {
    if (TT.G.screen !== previousScreen || TT.G.paused !== previousPaused) {
      previousScreen = TT.G.screen;
      previousPaused = TT.G.paused;
      refresh();
      positionAnchor();
    }
  }, 200);

  status.textContent = startupErrors.join('\n') || (records.size ? '已恢复本地 AI，普通对战和 1 打多均可选择。' : '尚未导入本地 AI。');
  refresh();
  positionAnchor();
})();
