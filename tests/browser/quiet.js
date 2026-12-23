// Import first in a test page: nothing reaches the speakers unless the address has ?sound=1.
// The app still reads and sets `muted` as usual; only the real output is off.
if (!new URLSearchParams(location.search).has('sound')) {
  const media = HTMLMediaElement.prototype;
  const nativeMuted = Object.getOwnPropertyDescriptor(media, 'muted');
  const nativePlay = media.play;
  const appMuted = new WeakMap();
  Object.defineProperty(media, 'muted', {
    configurable: true,
    get() { return appMuted.get(this) ?? false; },
    set(value) {
      if (this.muted === Boolean(value)) return;
      appMuted.set(this, Boolean(value));
      this.dispatchEvent(new Event('volumechange'));
    },
  });
  media.play = function play() {
    nativeMuted.set.call(this, true);
    return nativePlay.call(this);
  };
  const NativeAudioContext = window.AudioContext;
  window.AudioContext = class extends NativeAudioContext {
    constructor(options) { super({ ...options, sinkId: { type: 'none' } }); }
  };
}
