type WindowAudioContext = {
  prototype: AudioContext;
  new (contextOptions?: AudioContextOptions): AudioContext;
};

/**
 * @throws Error - When AudioContext is not available in the window
 */
function createAudioContext(): AudioContext {
  let cls = 'AudioContext' in window ? window.AudioContext : undefined;
  if (cls) {
    return new cls();
  }

  if ('webkitAudioContext' in window) {
    cls = window.webkitAudioContext as WindowAudioContext;
    if (cls) {
      return new cls();
    }
  }

  throw new Error('AudioContext not available');
}

export const audioContext = createAudioContext();
