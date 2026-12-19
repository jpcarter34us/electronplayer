import { nativeImage, TouchBar } from 'electron';
import type { BackendEvent, PlaybackState, Track } from '../shared/backend';
import type { NativeMethod } from './native';

const { TouchBarButton, TouchBarLabel, TouchBarPopover, TouchBarSlider, TouchBarSpacer } = TouchBar;

type Call = (method: NativeMethod, args: unknown[]) => Promise<unknown>;

/** How long position updates are ignored after the user moves the seek slider. */
const SCRUB_HOLD_MS = 700;
/** Seeks are sent once the slider has been still this long. */
const SEEK_DEBOUNCE_MS = 150;
const TITLE_MAX = 32;

const icon = (name: string) => nativeImage.createFromNamedImage(name);

const fmt = (ms: number) => {
  if (ms < 0) return '--:--';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const truncate = (s: string) => (s.length > TITLE_MAX ? s.slice(0, TITLE_MAX - 1) + '…' : s);

/**
 * What the Touch Bar shows (Settings > Touch Bar). 'player' is the full
 * control set, trimmed by the show flags; 'quicktime' copies QuickTime
 * Player: play/pause, elapsed time, a wide scrubber and time remaining.
 */
export interface TouchBarLayout {
  style: 'player' | 'quicktime';
  prevNext: boolean;
  title: boolean;
  seek: boolean;
  time: boolean;
  volume: boolean;
}

const SHOW_KEYS = { prevNext: 'prev_next', title: 'title', seek: 'seek', time: 'time', volume: 'volume' } as const;

/** Reads the layout from libaudcore's config ([electron] touchbar_*). */
export async function loadTouchBarLayout(call: Call): Promise<TouchBarLayout> {
  const get = (name: string, type: 'bool' | 'int') => call('getConfig', ['electron', name, type]);
  // Unset booleans read as false, so turn every item on the first time.
  if (!(await get('touchbar_defaults', 'bool'))) {
    for (const key of Object.values(SHOW_KEYS)) await call('setConfig', ['electron', `touchbar_show_${key}`, 'bool', true]);
    await call('setConfig', ['electron', 'touchbar_defaults', 'bool', true]);
  }
  const layout = { style: (await get('touchbar_style', 'int')) === 1 ? 'quicktime' : 'player' } as TouchBarLayout;
  for (const [field, key] of Object.entries(SHOW_KEYS)) layout[field as keyof typeof SHOW_KEYS] = !!(await get(`touchbar_show_${key}`, 'bool'));
  return layout;
}

/** True if a setConfig call changes the Touch Bar layout. */
export const isTouchBarSetting = (args: unknown[]) => args[0] === 'electron' && String(args[1]).startsWith('touchbar_');

/**
 * Touch Bar playback controls driven directly by libaudcore in the main
 * process. Feed it every BackendEvent via update(); setLayout() builds a new
 * Touch Bar and hands it to onTouchBar.
 */
export function createPlaybackTouchBar(call: Call, onTouchBar: (touchBar: TouchBar) => void) {
  const send = (method: NativeMethod, ...args: unknown[]) => void call(method, args).catch(() => {});

  let tracks: Track[] = [];
  let state: PlaybackState | undefined;
  let scrubUntil = 0;
  let seekTimer: NodeJS.Timeout | undefined;
  let layout: TouchBarLayout = { style: 'player', prevNext: true, title: true, seek: true, time: true, volume: true };

  const playIcons = { play: icon('NSTouchBarPlayTemplate'), pause: icon('NSTouchBarPauseTemplate') };

  // Items are made afresh for each layout, so an old Touch Bar never
  // shares them with the new one.
  function build() {
    const prev = new TouchBarButton({ icon: icon('NSTouchBarSkipBackTemplate'), accessibilityLabel: 'Previous', click: () => send('prev') });
    const playPause = new TouchBarButton({
      icon: playIcons.play,
      accessibilityLabel: 'Play',
      // Same rule as the toolbar button: pause toggles while a song is loaded.
      click: () => send(state?.playing ? 'pause' : 'play'),
    });
    const next = new TouchBarButton({ icon: icon('NSTouchBarSkipAheadTemplate'), accessibilityLabel: 'Next', click: () => send('next') });
    const title = new TouchBarLabel({ label: 'ElectronPlayer' });
    const elapsed = new TouchBarLabel({ label: fmt(-1) });
    const remaining = new TouchBarLabel({ label: fmt(-1) });

    // Slider units are seconds.
    const seek = new TouchBarSlider({
      minValue: 0,
      maxValue: 1,
      value: 0,
      change: (seconds) => {
        scrubUntil = Date.now() + SCRUB_HOLD_MS;
        showTime(seconds * 1000);
        clearTimeout(seekTimer);
        seekTimer = setTimeout(() => send('seek', Math.round(seconds * 1000)), SEEK_DEBOUNCE_MS);
      },
    });

    const volumeSlider = new TouchBarSlider({
      minValue: 0,
      maxValue: 100,
      value: 100,
      change: (volume) => send('setVolume', Math.round(volume)),
    });
    const volume = new TouchBarPopover({
      icon: icon('NSTouchBarAudioOutputVolumeHighTemplate'),
      items: new TouchBar({ items: [volumeSlider] }),
      showCloseButton: true,
    });

    const quicktime = layout.style === 'quicktime';
    const items = quicktime
      ? [playPause, elapsed, seek, remaining]
      : [
          ...(layout.prevNext ? [prev, playPause, next] : [playPause]),
          ...(layout.title ? [new TouchBarSpacer({ size: 'small' }), title] : []),
          ...(layout.seek ? [seek] : []),
          ...(layout.volume ? [volume] : []),
        ];
    // The QuickTime layout shows times in its own labels, not on the slider.
    if (!quicktime && layout.time) seek.label = fmt(-1);
    return { touchBar: new TouchBar({ items }), playPause, title, seek, elapsed, remaining, volumeSlider };
  }

  let ui = build();

  // Only assign changed values: every assignment redraws the Touch Bar.
  function set<T extends object, K extends keyof T>(item: T, key: K, value: T[K]) {
    if (item[key] !== value) item[key] = value;
  }

  function showTime(time: number) {
    const length = state?.length ?? -1;
    if (layout.style === 'quicktime') {
      set(ui.elapsed, 'label', fmt(length > 0 ? time : -1));
      set(ui.remaining, 'label', length > 0 ? `-${fmt(Math.max(0, length - time))}` : fmt(-1));
    } else if (layout.time) set(ui.seek, 'label', fmt(length > 0 ? time : -1));
  }

  function render() {
    if (!state) return;
    const playing = state.playing && !state.paused;
    set(ui.playPause, 'icon', playing ? playIcons.pause : playIcons.play);
    set(ui.playPause, 'accessibilityLabel', playing ? 'Pause' : 'Play');

    const track = tracks[state.position];
    // Track titles follow the "Title format" setting, which includes the artist.
    set(ui.title, 'label', truncate(track?.title ?? 'ElectronPlayer'));

    if (Date.now() >= scrubUntil) {
      set(ui.seek, 'maxValue', Math.max(1, Math.round(state.length / 1000)));
      set(ui.seek, 'value', state.length > 0 ? Math.round(state.time / 1000) : 0);
      showTime(state.time);
    }
    set(ui.volumeSlider, 'value', state.volume);
  }

  return {
    get touchBar() {
      return ui.touchBar;
    },
    setLayout(next: TouchBarLayout) {
      layout = next;
      ui = build();
      render();
      onTouchBar(ui.touchBar);
    },
    update(event: BackendEvent) {
      if (event.type === 'state') state = event.state;
      else if (event.type === 'playlist') tracks = event.tracks;
      else return;
      render();
    },
  };
}
