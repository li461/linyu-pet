/**
 * yangbiao desktop helper —— 音效（WebAudio 现场合成）。
 *
 * 为什么不用音频文件：一条 wav/mp3 最少几十 KB，还得进 asar、还得管加载失败兜底；
 * 桌宠只需要"咔""啵"这种几十毫秒的小动静，用振荡器现场合成既零素材、零网络，
 * 又能按参数微调音色。整个模块只有一个 AudioContext 和一个总音量节点，空闲不占资源。
 *
 * 开关与音量来自配置文件的 `sound` 段（缺字段一律按开启处理）：
 *   { "enabled": true, "volume": 0.35, "click": true, "whisper": true, "land": true }
 *
 * 调用方只需 Sfx.play('click' | 'whisper' | 'land')，任何异常都在内部吞掉——
 * 音效永远不该把桌宠搞崩。
 */
'use strict';

const Sfx = (function () {
  /** @type {AudioContext | null} */
  let ctx = null;
  /** @type {GainNode | null} 总音量 */
  let master = null;
  let cfg = { enabled: true, volume: 0.35, click: true, whisper: true, land: true };
  /** 上一次发声时间（ms）：极短间隔内连点会糊成噪音，压掉 */
  let lastAt = 0;
  /** 连续发声的最小间隔 */
  const MIN_GAP_MS = 45;

  /** 懒建 AudioContext（必须有用户手势才能保证未静音；策略已开 autoplay-policy，这里只是保险） */
  function ensure() {
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC();
    } catch {
      return null;
    }
    master = ctx.createGain();
    master.gain.value = clamp01(cfg.volume);
    master.connect(ctx.destination);
    return ctx;
  }

  function clamp01(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0.35;
    return Math.max(0, Math.min(1, n));
  }

  /**
   * 一个带包络的正弦/三角音。
   * @param {number} t0 相对当前时间的起始偏移（秒）
   * @param {object} o { freq, to, dur, type, gain }
   */
  function tone(t0, o) {
    if (!ctx || !master) return;
    const start = ctx.currentTime + t0;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(o.freq, start);
    // 频率滑到 to（缺省不滑）：小动物的"啵"全靠这一下上扬/下坠
    if (o.to && o.to !== o.freq) osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.to), start + o.dur);
    // 包络：3ms 起音（防爆音）→ 指数衰减到 ~0
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.gain), start + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, start + o.dur);
    osc.connect(g);
    g.connect(master);
    osc.start(start);
    osc.stop(start + o.dur + 0.02);
    // 播完自动断开，别让节点图越堆越长
    osc.onended = () => {
      try {
        osc.disconnect();
        g.disconnect();
      } catch {
        /* 已断开 */
      }
    };
  }

  /** 一小段带通噪声（落地"噗"的质感） */
  function noise(t0, dur, gain, hz) {
    if (!ctx || !master) return;
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = hz;
    bp.Q.value = 0.8;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(bp);
    bp.connect(g);
    g.connect(master);
    src.start(ctx.currentTime + t0);
    src.onended = () => {
      try {
        src.disconnect();
        bp.disconnect();
        g.disconnect();
      } catch {
        /* 已断开 */
      }
    };
  }

  /** 各类音效的配方（都很短：45~190ms，桌宠不该抢注意力） */
  const RECIPES = {
    // 点击回应：两连「啾」，上行，像被点了一下开心地应一声
    click(t) {
      tone(t, { freq: 988, to: 1319, dur: 0.07, type: 'sine', gain: 0.5 });
      tone(t + 0.055, { freq: 1319, to: 1568, dur: 0.09, type: 'sine', gain: 0.34 });
    },
    // 碎碎念：柔和的下滑气音，比点击闷一档
    whisper(t) {
      tone(t, { freq: 660, to: 523, dur: 0.13, type: 'triangle', gain: 0.3 });
      noise(t, 0.09, 0.05, 1800);
    },
    // 落地：低频闷响 + 一点沙沙，甩出去砸地上
    land(t) {
      tone(t, { freq: 190, to: 88, dur: 0.16, type: 'sine', gain: 0.55 });
      noise(t, 0.1, 0.12, 900);
    },
  };

  return {
    /**
     * 应用配置（可多次调用；缺字段按默认开启）。
     * @param {{enabled?: boolean, volume?: number, click?: boolean, whisper?: boolean, land?: boolean}} c
     */
    configure(c) {
      if (!c || typeof c !== 'object') return;
      cfg = Object.assign({}, cfg, c);
      if (master) master.gain.value = clamp01(cfg.volume);
    },
    /**
     * 播一个音效。
     * @param {'click'|'whisper'|'land'} kind
     * @param {number} [scale] 强度倍率（落地按冲击速度给，click 不传）
     */
    play(kind, scale) {
      try {
        if (cfg.enabled === false) return false;
        if (cfg[kind] === false) return false;
        const recipe = RECIPES[kind];
        if (!recipe) return false;
        const now = Date.now();
        if (now - lastAt < MIN_GAP_MS) return false;
        if (!ensure()) return false;
        lastAt = now;
        // 强度：0.35~1，给落地留一点力度差异
        const k = Number.isFinite(scale) ? Math.max(0.35, Math.min(1, scale)) : 1;
        if (master) master.gain.setTargetAtTime(clamp01(cfg.volume) * k, ctx.currentTime, 0.01);
        recipe(0);
        // 强度是瞬时修改：下一拍回正，避免影响后续音效
        if (master && k !== 1) {
          master.gain.setTargetAtTime(clamp01(cfg.volume), ctx.currentTime + 0.2, 0.05);
        }
        return true;
      } catch {
        return false;
      }
    },
  };
})();
