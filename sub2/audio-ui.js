/* HTML editions only. All persistent controls live inside the existing console. */
function initAudioUI(panel, mobile) {
  const engine = window.__haloAudio;
  const config = { audioReact: 1, audioSens: 1, audioSpectrum: 1, audioStyle: 'balanced' };
  function setParam(key, value) {
    config[key] = value;
    engine.configure({ enabled: config.audioReact, sensitivity: config.audioSens,
      spectrum: config.audioSpectrum, style: config.audioStyle });
  }
  const style = document.createElement('style');
  style.textContent = `
    #audioPrompt{position:absolute;z-index:20;right:16px;bottom:16px;border-radius:10px;
      width:min(374px,calc(100vw - 28px));padding:14px 16px;border:1px solid #41444b;background:rgba(12,14,18,.96);
      color:#eff1f6;box-shadow:0 8px 28px #0007;font:13px/1.6 system-ui,sans-serif;text-align:left}
    #audioPrompt b{display:flex;align-items:center;gap:8px;font-weight:600;letter-spacing:.6px}
    #audioPrompt b::before{content:'';width:3px;height:13px;background:var(--pink)}
    #audioPrompt small{margin-left:auto;color:#a9adb7;letter-spacing:1.6px;font:10px monospace}
    #audioPrompt p{margin:5px 0 12px;color:#bac0cb;font-size:12px}
    #audioPrompt div{display:flex;gap:8px}
    #audioPrompt button{cursor:pointer;font:inherit;padding:6px 14px;background:transparent;color:inherit;border:1px solid var(--line2)}
    #audioPrompt #audioStart{background:#e5e7ec;color:#101216;border-color:#e5e7ec;font-weight:600}
    #audioPrompt button:hover,#colorPop #audioCapture:hover{border-color:var(--pink)}
    #audioPrompt button:disabled{opacity:.6}
    #colorPop #audioSens{width:46%}
    #colorPop #audioHint{color:var(--pink)}
    #colorPop{width:min(304px,calc(100vw - 28px));max-height:min(95%,76dvh);overflow:auto;overscroll-behavior:contain}
    #colorPop .crow{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:9px;font:12px/1.5 system-ui}
    #colorPop details,#colorPop>label{border-top:1px solid var(--line);padding-top:9px;margin-top:10px}
    #colorPop summary{font-size:13px;cursor:pointer}
    #colorPop select,#colorPop #audioCapture,#colorPop #audioStyle{font:inherit;color:inherit;background:transparent;border:1px solid var(--line2);padding:4px;border-radius:4px}
    #colorPop option{background:Canvas;color:CanvasText}
    #colorPop #audioCapture{cursor:pointer;flex:none}
    body:not([data-theme="dark"]) #audioPrompt{background:#faf9f6;color:#171e24;border-color:#cccac5;box-shadow:0 6px 24px #25231f19}
    body:not([data-theme="dark"]) #audioPrompt :is(p,small){color:#525960}
    body:not([data-theme="dark"]) #audioPrompt #audioStart{background:#075751;color:white;border-color:#075751}
    #colorPop.open ~ #audioPrompt{visibility:hidden;pointer-events:none}
    @media(max-width:1020px){
      #audioPrompt{position:relative;inset:auto;margin:0 auto 12px;padding:10px 12px;grid-row:1;width:min(100%,470px)}
      #audioPrompt p{margin:3px 0 7px}
    }
    @media(max-width:740px){#stageWrap:has(#audioPrompt[hidden]){padding-top:116px}}
    @media(pointer:coarse){#audioPrompt button{min-height:42px}}`;
  document.head.appendChild(style);
  const card = document.createElement('aside');
  card.id = 'audioPrompt';
  card.lang = 'zh-CN';
  const startLabel = mobile ? '开启麦克风律动' : '开启律动';
  const description = mobile ? '允许使用麦克风，让巨环跟随身边的音乐跳动。' : '在浏览器共享窗口勾选「共享系统音频」，让巨环跟随电脑播放的音乐跳动。';
  card.innerHTML = `<b>开启实时音乐律动？<small>AUDIO / SYNC</small></b>
    <p role="status">${description}</p>
    <div><button id="audioStart">${startLabel}</button><button id="audioSkip">暂不开启</button></div>`;
  panel.after(card);
  const section = document.createElement('details');
  section.open = true;
  section.innerHTML = `<summary>音乐律动</summary>
    <div class="crow"><label><input id="audioReact" type="checkbox">音频律动响应</label>
      <label><input id="audioSpectrum" type="checkbox">环内刻度频谱律动</label></div>
    <div class="crow"><label for="audioSens">律动灵敏度</label><input id="audioSens" type="range" min="0.2" max="2.5" step="0.05"><output for="audioSens"></output></div>
    <div class="crow"><label for="audioStyle">律动风格</label><select id="audioStyle">
      <option value="balanced">均衡精密</option><option value="punchy">重低音冲击</option><option value="gentle">轻柔护眼</option></select></div>
    <div class="crow"><button id="audioCapture"></button><span id="audioHint" role="status"></span></div>`;
  panel.append(section);
  const controls = section.querySelectorAll('input,select');
  const primary = card.querySelector('#audioStart'), manual = section.querySelector('button');
  const hint = section.querySelector('#audioHint');
  const capturing = () => ['mic', 'system'].includes(engine.getMode());
  function syncAudioPanel() {
    for (const el of controls) {
      if (el.type === 'checkbox') el.checked = !!config[el.id];
      else el.value = config[el.id];
    }
    section.querySelector('output').value = Number(config.audioSens).toFixed(2);
    manual.textContent = (capturing() ? '停止' : '开启') + (mobile ? '麦克风律动' : '系统音频律动');
  }
  engine.onStatusChange(syncAudioPanel);
  section.addEventListener('input', e => {
    const el = e.target;
    setParam(el.id, el.type === 'checkbox' ? +el.checked : el.type === 'range' ? +el.value : el.value);
    syncAudioPanel();
  });
  async function toggle() {
    hint.textContent = '';
    if (capturing()) { engine.stopCapture(); return; }
    primary.disabled = manual.disabled = true;
    const result = await (mobile ? engine.startMic() : engine.startSystemAudio());
    primary.disabled = manual.disabled = false;
    if (result === 'ok') {
      card.hidden = true;
      setParam('audioReact', 1);
      syncAudioPanel();
      return;
    }
    const message = {
      missing: mobile ? '未检测到麦克风，请检查设备。' : '未检测到音频，请勾选「共享系统音频」。',
      cancelled: '未授权，可重试或稍后在控制台开启。',
      unsupported: '当前环境不支持采集，请使用支持此功能的安全浏览器环境。',
      failed: '暂时无法采集，请检查设备和权限。'
    }[result];
    primary.textContent = '重试';
    card.querySelector('p').textContent = hint.textContent = message;
  }
  function dismiss() {
    if (card.hidden) return;
    card.hidden = true;
    if (primary.disabled) engine.stopCapture();
  }
  primary.onclick = manual.onclick = toggle;
  card.querySelector('#audioSkip').onclick = dismiss;
  card.ondblclick = e => e.stopPropagation();
  document.addEventListener('keydown', e => { if (e.key === 'Escape') dismiss(); });

  syncAudioPanel();
}
