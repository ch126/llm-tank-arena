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

  const style = document.createElement('style');
  style.textContent = '#ai-import{position:fixed;top:8px;left:8px;z-index:20;max-width:min(340px,calc(100vw - 32px));padding:10px 12px;background:#fff;color:#222;border:1px solid #aaa;border-radius:10px;font:13px/1.5 system-ui;box-shadow:0 2px 12px #0003}#ai-import summary{cursor:pointer;font-weight:600}#ai-import p{margin:8px 0}#ai-import button,#ai-import select{font:inherit;margin:3px;padding:4px;max-width:100%}#ai-import-status{white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto}#ai-drop{position:fixed;inset:0;z-index:30;display:none;place-items:center;background:#102b46dc;color:white;font:24px system-ui;pointer-events:none;border:5px dashed #7dd3fc;box-sizing:border-box}#ai-import-seats label{display:flex;align-items:center;gap:8px}#ai-import-seats select{flex:1;min-width:0}';
  document.head.append(style);
  const panel = document.createElement('details'); panel.id = 'ai-import';
  panel.innerHTML = '<summary>＋ 导入本地 AI</summary><p>拖入 .js 文件，或点击选择。仅保存在此浏览器，不上传。请只导入可信代码。</p><button type="button" id="ai-import-pick">选择 .js 文件</button><input type="file" accept=".js" multiple hidden><button type="button" id="ai-import-clear">清除本地 AI</button><p id="ai-import-status" role="status" aria-live="polite"></p><div id="ai-import-seats"></div>';
  document.body.append(panel);
  const overlay = document.createElement('div'); overlay.id = 'ai-drop'; overlay.textContent = '松开以导入 AI · 支持多个 .js 文件'; document.body.append(overlay);
  const input = panel.querySelector('input'), status = panel.querySelector('#ai-import-status'), seats = panel.querySelector('#ai-import-seats');
  const isVersus = !!document.getElementById('setup');
  function refresh() {
    panel.querySelector('summary').textContent = `＋ 导入本地 AI${records.size ? '（' + records.size + ' 个文件）' : ''}`;
    seats.replaceChildren();
    if (isVersus) { window.dispatchEvent(new Event('tt-ai-imported')); return; }
    if (!records.size || TT.G.screen !== 'controls') return;
    const hint = document.createElement('p'); hint.textContent = '选择驾驶员（也可使用游戏内下拉框）：'; seats.append(hint);
    for (let id = 1; id <= Math.max(2, TT.G.mode); id++) {
      const label = document.createElement('label'); label.append(`${id} 号位`);
      const select = document.createElement('select');
      const names = TT.G.mode === 1 ? (id === 1 ? ['human'] : TT.contestants().filter(n => n !== 'chaser')) : [...(id <= 4 ? ['human'] : []), ...TT.contestants()];
      for (const name of names) { const option = document.createElement('option'); option.value = name; option.textContent = name === 'human' ? '人（键盘）' : TT.aiLabel(name); select.append(option); }
      select.value = TT.G.controllers[id];
      select.onchange = () => { TT.setController(id, select.value); TT.G.ready[id] = select.value !== 'human'; TT.render(); };
      label.append(select); seats.append(label);
    }
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify([...records.values()].map(({filename,source}) => ({filename,source})))); return ''; }
    catch (_) { return '\n浏览器存储不可用或已满：本次可用，刷新后可能丢失。'; }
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
      } catch (error) { messages.push(`${file.name}：导入失败，${error.message}`); }
    }
    status.textContent = messages.join('\n') + save() + '\n在对战设置中选择；正在进行的对局从下局生效。';
    panel.open = true; refresh();
  }
  const enqueue = files => { queue = queue.then(() => importFiles(files)).catch(error => { status.textContent = error.message; }); };
  panel.querySelector('#ai-import-pick').onclick = () => input.click();
  input.onchange = () => { enqueue([...input.files]); input.value = ''; };
  panel.querySelector('#ai-import-clear').onclick = () => {
    queue = queue.then(() => {
      try { localStorage.removeItem(KEY); } catch (_) { status.textContent = '无法清除浏览器存储，请在浏览器设置中清除此站点数据。'; return; }
      for (const id of localIds) delete TT.CONTROLLERS[id];
      records.clear(); localIds.clear();
      for (let id = 1; id <= TT.MAX_PLAYERS; id++) if (!TT.CONTROLLERS[TT.G.controllers[id]] && TT.G.controllers[id] !== 'human') TT.setController(id, 'human');
      TT.goMenu(); status.textContent = '已清除本地 AI，并返回菜单。'; refresh();
    });
  };
  // Prevent file drops from navigating away from the game.
  window.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; overlay.style.display = 'grid'; } });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) overlay.style.display = 'none'; });
  window.addEventListener('drop', e => { e.preventDefault(); overlay.style.display = 'none'; if (e.dataTransfer.files.length) enqueue([...e.dataTransfer.files]); });
  panel.addEventListener('keydown', e => e.stopPropagation());
  panel.addEventListener('keyup', e => e.stopPropagation());
  panel.addEventListener('toggle', refresh);
  window.addEventListener('load', refresh);
  window.addEventListener('storage', e => { if (e.key === KEY) status.textContent = '其他页面已更新本地 AI，刷新此页即可同步。'; });
  let previousScreen;
  setInterval(() => { if (TT.G.screen !== previousScreen) { previousScreen = TT.G.screen; refresh(); } }, 250);
  status.textContent = startupErrors.join('\n') || (records.size ? '已恢复本地 AI，普通对战和 1 打多均可选择。' : '尚未导入本地 AI。');
  refresh();
})();
