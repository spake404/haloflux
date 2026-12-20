/* HTML editions only. All persistent controls live inside the existing console. */
function initAudioUI(panel, config, setParam, mobile) {
  const engine = window.__haloAudio;
  const style = document.createElement('style');
  style.textContent = `
    #audioPrompt{position:fixed;z-index:45;left:50%;transform:translateX(-50%);bottom:calc(18px + env(safe-area-inset-bottom));
      width:min(374px,calc(100vw - 28px));padding:14px 16px;border:1px solid #41444b;background:rgba(12,14,18,.96);
      color:#eff1f6;box-shadow:0 8px 28px #0007;font:13px/1.6 system-ui,sans-serif;text-align:left}
    #audioPrompt b{display:flex;align-items:center;gap:8px;font-weight:600;letter-spacing:.6px}
    #audioPrompt b::before{content:'';width:3px;height:13px;background:var(--pink)}
    #audioPrompt small{margin-left:auto;color:#a9adb7;letter-spacing:1.6px;font:10px monospace}
    #audioPrompt p{margin:5px 0 12px;color:#bac0cb;font-size:12px}
    #audioPrompt div{display:flex;gap:8px}
    #audioPrompt button{cursor:pointer;font:inherit;padding:6px 14px;background:transparent;color:var(--text);border:1px solid var(--line2)}
    #audioPrompt #audioStart{background:#e5e7ec;color:#101216;border-color:#e5e7ec;font-weight:600}
    #audioPrompt button:hover,#cpanel #audioCapture:hover{border-color:var(--pink)}
    #audioPrompt button:disabled{opacity:.6}
    #cpanel #audioStyle{font:inherit;color:var(--white);background:var(--panel);border:1px solid var(--line2);padding:4px}
    #cpanel #audioSens{width:46%}
    #cpanel #audioHint{color:var(--pink)}
    .music.live .eq b{animation:none;background:var(--white)}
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
  document.body.appendChild(card);
  const section = document.createElement('details');
  section.open = true;
  section.innerHTML = `<summary>音乐律动</summary>
    <div class="crow"><label><input id="audioReact" type="checkbox">音频律动响应</label>
      <label><input id="audioSpectrum" type="checkbox">环内刻度频谱律动</label></div>
    <div class="crow"><label for="audioSens">律动灵敏度</label><input id="audioSens" type="range" min="0.2" max="2.5" step="0.05"><output for="audioSens"></output></div>
    <div class="crow"><label for="audioStyle">律动风格</label><select id="audioStyle">
      <option value="balanced">均衡精密</option><option value="punchy">重低音冲击</option><option value="gentle">轻柔护眼</option></select></div>
    <div class="crow"><button id="audioCapture"></button><span id="audioHint" role="status"></span></div>`;
  panel.querySelector('.body').prepend(section);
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
    if (panel.classList.contains('open')) card.hidden = true;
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

  const music = document.querySelector('.music'), bars = music.querySelectorAll('.eq b');
  const keys = ['bass', 'mid', 'high'];
  let live = false;
  function updateMusicEQ(a) {
    if (!live && !a.active) return;
    if (live !== a.active) music.classList.toggle('live', live = a.active);
    bars.forEach((bar, i) => { bar.style.height = live ? Math.round(2 + 6 * a[keys[i]]) + 'px' : ''; });
  }
  return { syncAudioPanel, updateMusicEQ };
}
