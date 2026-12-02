import GUI from 'lil-gui';

export interface DebugTuning {
  exposure: number;
  baseFov: number;
  sensitivity: number;
  maxDpr: number;
  bodycam: boolean;
}

export class DebugTools {
  private gui: GUI | null = null;

  constructor(tuning: DebugTuning, onChange: () => void) {
    const enabled = new URLSearchParams(window.location.search).has('debug');
    if (!enabled) return;

    this.gui = new GUI({ title: 'IRON VEIL // Tuning' });
    this.gui.add(tuning, 'exposure', 0.6, 1.8, 0.01).onChange(onChange);
    this.gui.add(tuning, 'baseFov', 60, 95, 1).onChange(onChange);
    this.gui.add(tuning, 'sensitivity', 0.00025, 0.0045, 0.00005).onChange(onChange);
    this.gui.add(tuning, 'maxDpr', 1, 2, 0.25).onChange(onChange);
    this.gui.add(tuning, 'bodycam').onChange(onChange);
  }

  setHidden(hidden: boolean): void {
    if (!this.gui) return;
    if (hidden) this.gui.hide();
    else this.gui.show();
  }

  dispose(): void {
    this.gui?.destroy();
    this.gui = null;
  }
}
